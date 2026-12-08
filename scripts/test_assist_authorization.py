"""P0-01 剩余项验收：旧 assist 入口（JSON / SSE）统一记忆授权收口。

缺陷（REAUDIT-009C-01B 第 14 项 / 第 2 项，独立复审反例）：
**全局记忆关闭时，旧 assist JSON 与 SSE 在请求传 `useMemory:true` 时各向模型实发 1 包
记忆派生历史。** 根因是 `aiProvider.prepareAssistOutbound()` 只按**请求级** `useMemory`
决定过滤，没有接入服务端全局闸门，于是旧入口自实现了一套与统一策略不一致的默认值。

本脚本的验收口径（真实 HTTP + 本地模型协议捕获桩，捕获桩记录**每一个**出站请求包）：
  1. 全局开 + 请求关 → 记忆派生历史被扣留（0 标记）。
  2. **全局关 + 请求开（复审反例）** → 0 标记；且 `useMemory:true` 不得扩大授权。
  3. 全局开 + 请求开 → 正例：历史真实回传，标记进入出站载荷。
  4. 验签的普通历史在全局关时仍回传（连续性不牺牲）。
  5. JSON 与 SSE 两条通道都要测。
  6. 失败分支（连接失败 / 上游无效）不得报「已发送」。

合成标记只写在长期记忆与由它派生的历史文本里，不写进念头 / 主题 / 计划，
因此它一旦出现在请求包里，就只能来自记忆派生历史。

测试隔离（TASK-009C-01C §2 fail-closed 守卫）：
  - `SHINIAN_TEST_ROOT` 与其余六个数据路径**全部**指向同一个临时根；
  - 启动子进程前先**剥离继承**的数据环境变量
    （`SHINIAN_TENANT_DB` 优先于 `DATABASE_URL`，继承值会越界初始化真实库）；
  - 运行前后核对仓库 `db/`、`backups/` 未被触碰。

运行：
  python -u scripts/test_assist_authorization.py
"""
import json
import os
import socket
import subprocess
import sys
import urllib.request
from contextlib import closing
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Thread
from time import sleep
from urllib.error import HTTPError
from urllib.request import ProxyHandler

from common import Checker, Client, TEST_OWNER_ENV

ROOT = Path(__file__).resolve().parents[1]
MARK = "ZXQ-ASSIST-4412"

# 六个数据路径 + 隔离根：测试必须**全部**显式固定，且全部落在同一个临时根内。
DATA_ENV_VARS = (
    "SHINIAN_TEST_ROOT",
    "SHINIAN_TENANT_DB",
    "SHINIAN_CONTROL_DB",
    "DATABASE_URL",
    "SHINIAN_RESOURCE_DIR",
    "SHINIAN_MASTER_KEY_FILE",
    "SHINIAN_BACKUP_DIR",
)

# ---- 本地模型协议捕获桩：记录每一个真实出站请求包 ------------------------------
CAPTURED: list = []


def flatten(content):
    if content is None:
        return ""
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts = []
        for part in content:
            if isinstance(part, dict):
                parts.append(part.get("text") or "")
            else:
                parts.append(str(part))
        return "".join(parts)
    return json.dumps(content, ensure_ascii=False)


def stub_reply(user_text, system_text):
    """含标记时「原样把记忆说出来」，复刻审计反例的模型行为。"""
    combined = user_text + "\n" + system_text
    is_assist = "辅助记录伙伴" in system_text
    if is_assist:
        if MARK in combined:
            return f"助手回答：你的时钟方案是 {MARK}，用 HSE 外部晶振。"
        return "助手回答：明白了，请继续说。"
    if MARK in combined:
        return json.dumps({"answer": f"你的方案是 {MARK}。", "sourceRefs": []}, ensure_ascii=False)
    return json.dumps({"answer": "好的，我记下了。", "sourceRefs": []}, ensure_ascii=False)


class StubServer(ThreadingHTTPServer):
    daemon_threads = True

    def handle_error(self, request, client_address):
        pass


class Model(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *_args):
        pass

    def do_POST(self):
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length).decode("utf-8", "replace")
        try:
            body = json.loads(raw)
        except json.JSONDecodeError:
            body = {}
        messages = body.get("messages") or []
        user = "\n".join(flatten(m.get("content")) for m in messages if m.get("role") == "user")
        system = "\n".join(flatten(m.get("content")) for m in messages if m.get("role") == "system")
        CAPTURED.append({
            "path": self.path, "bytes": len(raw.encode()), "raw": raw,
            "user": user, "system": system, "stream": bool(body.get("stream")),
        })

        reply = stub_reply(user, system)
        if body.get("stream"):
            chunks = [
                {"id": "fixture", "object": "chat.completion.chunk", "created": 1, "model": "fixture",
                 "choices": [{"index": 0, "delta": {"role": "assistant", "content": ""}, "finish_reason": None}]},
                {"id": "fixture", "object": "chat.completion.chunk", "created": 1, "model": "fixture",
                 "choices": [{"index": 0, "delta": {"content": reply}, "finish_reason": None}]},
                {"id": "fixture", "object": "chat.completion.chunk", "created": 1, "model": "fixture",
                 "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}],
                 "usage": {"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15}},
            ]
            payload = "".join(f"data: {json.dumps(c, ensure_ascii=False)}\n\n" for c in chunks)
            payload += "data: [DONE]\n\n"
            out = payload.encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream; charset=utf-8")
            self.send_header("Content-Length", str(len(out)))
            self.end_headers()
            self.wfile.write(out)
            return

        out = json.dumps({
            "id": "fixture", "object": "chat.completion", "created": 1, "model": "fixture",
            "choices": [{"index": 0, "message": {"role": "assistant", "content": reply},
                         "finish_reason": "stop"}],
            "usage": {"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15},
        }, ensure_ascii=False).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(out)))
        self.end_headers()
        self.wfile.write(out)


def free_port():
    with closing(socket.socket()) as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def server_env(work, port):
    """构造子进程环境：剥离继承的数据路径，再把七个变量全部指向同一个临时根。"""
    root = Path(work).resolve()
    env = {k: v for k, v in os.environ.items() if k not in DATA_ENV_VARS}
    env.update(TEST_OWNER_ENV)
    env.update({
        "HOST": "127.0.0.1",
        "PORT": str(port),
        "SHINIAN_TEST_ROOT": str(root),
        "SHINIAN_TENANT_DB": str(root / "assist.sqlite"),
        "DATABASE_URL": str(root / "assist.sqlite"),
        "SHINIAN_CONTROL_DB": str(root / "assist-control.sqlite"),
        "SHINIAN_RESOURCE_DIR": str(root / "files"),
        "SHINIAN_MASTER_KEY_FILE": str(root / "master.key"),
        "SHINIAN_BACKUP_DIR": str(root / "backups"),
    })
    env.pop("SHINIAN_RESET_OWNER_PASSWORD", None)
    env["NO_PROXY"] = "127.0.0.1,localhost"
    env["no_proxy"] = "127.0.0.1,localhost"
    return env


def assert_env_isolated(env, work):
    """启动前自检：七个变量都在同一个临时根内，且不指向仓库 db/ 或 backups/。"""
    root = Path(work).resolve()
    problems = []
    if env.get("SHINIAN_TEST_ROOT") != str(root):
        problems.append("SHINIAN_TEST_ROOT 未指向本次临时根")
    forbidden = [Path(ROOT, "db").resolve(), Path(ROOT, "backups").resolve()]
    for name in DATA_ENV_VARS:
        value = env.get(name)
        if not value:
            problems.append(f"{name} 未显式设置")
            continue
        resolved = Path(value).resolve()
        if resolved != root and root not in resolved.parents:
            problems.append(f"{name} 越界到 {resolved}")
        for bad in forbidden:
            if resolved == bad or bad in resolved.parents:
                problems.append(f"{name} 指向仓库正式目录 {bad}")
    if Path(work).resolve() == ROOT or ROOT in Path(work).resolve().parents:
        problems.append("临时根落在仓库目录内")
    assert not problems, "测试隔离自检失败：" + "；".join(problems)


def repo_data_snapshot():
    """仓库真实数据目录的快照（只读）：用于证明本轮没有触碰 db/ 与 backups/。"""
    snap = {}
    for relative in ("db", "backups"):
        directory = Path(ROOT, relative)
        if not directory.exists():
            snap[relative] = None
            continue
        entries = []
        for path in sorted(directory.rglob("*")):
            if path.is_file():
                stat = path.stat()
                entries.append([str(path.relative_to(ROOT)), stat.st_size, stat.st_mtime_ns])
        snap[relative] = entries
    return snap


class Server:
    def __init__(self, work):
        self.work = work
        self.proc = None
        self.log = None
        self.base = None
        self.client = None

    def start(self):
        port = free_port()
        env = server_env(self.work, port)
        assert_env_isolated(env, self.work)
        self.log = (Path(self.work) / f"app-{port}.log").open("w+", encoding="utf-8")
        self.proc = subprocess.Popen(
            ["node", "--import", "tsx", "src/server/index.ts"], cwd=ROOT,
            env=env, stdout=self.log, stderr=subprocess.STDOUT,
        )
        self.base = f"http://127.0.0.1:{port}"
        self.client = Client(self.base)
        self.client.opener.add_handler(ProxyHandler({}))
        for _ in range(400):
            try:
                if self.client.get("/api/session/check")[0] == 401:
                    self.client.login()
                    return self
            except OSError:
                pass
            if self.proc.poll() is not None:
                self.log.seek(0)
                raise AssertionError("服务未就绪：\n" + self.log.read())
            sleep(0.05)
        raise AssertionError("服务未就绪")

    def stop(self):
        if self.proc is not None:
            self.proc.terminate()
            self.proc.wait(30)
            self.proc = None
        if self.log is not None:
            self.log.close()
            self.log = None

    def log_text(self):
        if self.log is not None:
            self.log.flush()
            return Path(self.log.name).read_text(encoding="utf-8", errors="replace")
        return ""


def ok(client, method, path, body=None, expected=(200, 201, 202)):
    status, payload = client.request(method, path, body)
    assert status in expected, f"{method} {path} -> {status} {json.dumps(payload, ensure_ascii=False)[:400]}"
    return payload


def raw_post(client, path, body, timeout=60):
    req = urllib.request.Request(
        client.base + path, data=json.dumps(body).encode("utf-8"),
        headers={"Content-Type": "application/json", "Accept": "text/event-stream"},
        method="POST",
    )
    try:
        with client.opener.open(req, timeout=timeout) as res:
            return res.status, res.read().decode("utf-8", "replace")
    except HTTPError as exc:
        return exc.code, exc.read().decode("utf-8", "replace")


def sse_events(text):
    events = []
    for frame in text.split("\n\n"):
        name = None
        data = None
        for line in frame.split("\n"):
            if line.startswith("event: "):
                name = line[7:].strip()
            elif line.startswith("data: "):
                data = line[6:]
        if name or data:
            try:
                events.append((name, json.loads(data) if data else None))
            except json.JSONDecodeError:
                events.append((name, data))
    return events


def leaked(entries):
    return [entry for entry in entries if MARK in entry["raw"]]


def packets(limit=4):
    """逐通道捕获证据（脱敏：路径 / 字节数 / 是否含标记，不打印正文）。"""
    return [{"path": e["path"], "bytes": e["bytes"], "markInPayload": MARK in e["raw"]}
            for e in CAPTURED[:limit]]


EVIDENCE: list = []


def record(channel, outbound=None, extra=None):
    outbound = outbound or {}
    history = outbound.get("history") or {}
    entry = {
        "channel": channel,
        "packets": packets(),
        "packetCount": len(CAPTURED),
        "markInAnyPacket": bool(leaked(CAPTURED)),
        "outbound": {
            "allowMemory": outbound.get("allowMemory"),
            "memorySent": outbound.get("memorySent"),
            "memoryDerivedSent": outbound.get("memoryDerivedSent"),
            "memoryGate": outbound.get("memoryGate"),
            "history": {
                "received": history.get("received"),
                "forwarded": history.get("forwarded"),
                "sources": history.get("sources"),
                "withheld": len(history.get("withheld") or []),
                "withheldReasons": history.get("withheldReasons"),
            },
        } if outbound else None,
    }
    if extra:
        entry.update(extra)
    EVIDENCE.append(entry)


def gate_of(outbound):
    return outbound.get("memoryGate") or {}


def reasons_text(outbound):
    return " | ".join(((outbound.get("history") or {}).get("withheldReasons") or []))


def main():
    checker = Checker()
    before = repo_data_snapshot()
    print(f"[isolation] 已剥离继承数据环境变量: "
          f"{sorted(k for k in DATA_ENV_VARS if os.environ.get(k))}")

    with TemporaryDirectory(prefix="shinian-assist-auth-") as work:
        stub = StubServer(("127.0.0.1", 0), Model)
        Thread(target=stub.serve_forever, daemon=True).start()
        stub_base = f"http://127.0.0.1:{stub.server_port}"
        server = Server(work)
        try:
            server.start()
            client = server.client
            ok(client, "PUT", "/api/settings/ai", {
                "name": "fixture", "baseUrl": stub_base + "/v1", "apiKey": "fixture-model-key",
                "modelId": "fixture", "allowLocal": True,
            })

            # 合成标记只写进长期记忆；念头正文不含它。
            cap = ok(client, "POST", "/api/captures", {"rawText": "记录：STM32 项目在调试时钟配置"})["capture"]
            memory = ok(client, "POST", "/api/memories", {
                "kind": "decision",
                "content": f"{MARK} 已确认决定：时钟源固定使用 HSE，不用 HSI",
                "sourceRef": f"capture:{cap['id']}",
                "title": "时钟源决定",
                "scope": "global",
            })["memory"]

            def settings_memory(value):
                return ok(client, "PUT", "/api/settings/memory", {"longTermMemoryEnabled": value})

            checker.check(
                "A0 全局闸门默认开启（服务端权威值）",
                ok(client, "GET", "/api/settings/memory").get("longTermMemoryEnabled") is True,
                "GET /api/settings/memory",
            )
            checker.check(
                "A0b 合成记忆真实存在（扣留不等于删除）",
                any(m["id"] == memory["id"] for m in ok(client, "GET", "/api/memories")["items"]),
                "GET /api/memories",
            )

            # ==================== 第 1 步：全局开 + 请求开 = 正例 ====================
            seed_message = "我的时钟方案是什么？"
            seed_history = [{"role": "assistant", "text": f"上一轮回答：你的方案是 {MARK}"}]
            CAPTURED.clear()
            seed = ok(client, "POST", "/api/ai/assist-capture", {
                "message": seed_message, "history": seed_history, "useMemory": True,
            })
            seed_outbound = seed.get("outbound") or {}
            seed_gate = gate_of(seed_outbound)
            checker.check(
                "P1 全局开+请求开（JSON 正例）：记忆派生历史真实回传到模型（标记进入出站载荷）",
                len(CAPTURED) >= 1 and all(MARK in e["raw"] for e in CAPTURED),
                f"captured={len(CAPTURED)} {packets()}",
            )
            checker.check(
                "P1b 正例如实披露：allowMemory=true / memoryDerivedSent=true / 历史已回传",
                seed_outbound.get("allowMemory") is True
                and seed_outbound.get("memoryDerivedSent") is True
                and (seed_outbound.get("history") or {}).get("forwarded") == 1
                and len((seed_outbound.get("history") or {}).get("withheld") or []) == 0,
                json.dumps(seed_outbound, ensure_ascii=False)[:400],
            )
            checker.check(
                "P1c 三道闸门全部开启（全局 && 请求 && 场景）",
                seed_gate.get("global") is True and seed_gate.get("request") is True
                and seed_gate.get("scene") is True and seed_gate.get("allowed") is True
                and seed_gate.get("closed") == [],
                json.dumps(seed_gate, ensure_ascii=False)[:300],
            )
            provenance = seed.get("provenance") or {}
            checker.check(
                "P1d 服务端签发来源属性令牌（下一轮可验签回传）",
                isinstance(provenance.get("userMessage"), str) and isinstance(provenance.get("reply"), str)
                and MARK in str(seed.get("reply") or ""),
                json.dumps({k: (v or "")[:16] for k, v in provenance.items()}, ensure_ascii=False),
            )
            record("P1 /api/ai/assist-capture · 全局开 + 请求开（正例）", seed_outbound)

            # 下一轮要回传的历史：用户原话 + 由记忆派生的助手回答（均为服务端签发令牌）
            history = [
                {"role": "user", "text": seed_message, "provenance": provenance.get("userMessage")},
                {"role": "assistant", "text": seed.get("reply"), "provenance": provenance.get("reply")},
            ]

            # ============ 第 2 步：全局开 + 请求关 → 记忆派生历史必须被扣留 ============
            CAPTURED.clear()
            status, off_body = client.post("/api/ai/assist-capture", {
                "message": "接着刚才的说", "history": history, "useMemory": False,
            })
            off = (off_body or {}).get("outbound") or {}
            off_gate = gate_of(off)
            checker.check(
                "N1 全局开+请求关（JSON）：所有请求包里 0 个记忆派生标记",
                status == 200 and len(CAPTURED) >= 1 and not leaked(CAPTURED),
                f"status={status} captured={len(CAPTURED)} {packets()}",
            )
            checker.check(
                "N1b 响应如实：allowMemory=false / memoryDerivedSent=false / 记忆派生历史被扣留",
                off.get("allowMemory") is False and off.get("memoryDerivedSent") is False
                and off.get("memorySent") is False
                and (off.get("history") or {}).get("received") == 2
                and (off.get("history") or {}).get("forwarded") == 1
                and len((off.get("history") or {}).get("withheld") or []) == 1,
                json.dumps(off, ensure_ascii=False)[:420],
            )
            checker.check(
                "N1c withheldReasons 如实写明扣留理由（请求级关闭）",
                "memory_derived_history" in reasons_text(off)
                and "request_use_memory_false" in reasons_text(off),
                reasons_text(off),
            )
            checker.check(
                "N1d 闸门取值如实：global=true / request=false / allowed=false",
                off_gate.get("global") is True and off_gate.get("request") is False
                and off_gate.get("allowed") is False
                and off_gate.get("closed") == ["request_use_memory_false"],
                json.dumps(off_gate, ensure_ascii=False)[:300],
            )
            checker.check(
                "N1e 验签的普通历史仍回传（连续性不牺牲）",
                (off.get("history") or {}).get("forwarded") == 1
                and any(seed_message in e["raw"] for e in CAPTURED),
                packets(),
            )
            record("N1 /api/ai/assist-capture · 全局开 + 请求关", off)

            CAPTURED.clear()
            status, stream_text = raw_post(client, "/api/ai/assist-capture/stream", {
                "message": "再讲一遍刚才的方案", "history": history, "useMemory": False,
            })
            done = next((data for name, data in sse_events(stream_text) if name == "done"), None) or {}
            stream_off = done.get("outbound") or {}
            checker.check(
                "N2 全局开+请求关（SSE）：所有请求包里 0 个记忆派生标记",
                status == 200 and len(CAPTURED) >= 1 and not leaked(CAPTURED),
                f"status={status} captured={len(CAPTURED)} sse={stream_text[:100]!r} {packets()}",
            )
            checker.check(
                "N2b SSE done 事件与 JSON 入口同一口径（allowMemory=false / forwarded=1 / 扣留 1 条）",
                stream_off.get("allowMemory") is False
                and stream_off.get("memoryDerivedSent") is False
                and (stream_off.get("history") or {}).get("forwarded") == 1
                and len((stream_off.get("history") or {}).get("withheld") or []) == 1
                and "request_use_memory_false" in reasons_text(stream_off),
                json.dumps(stream_off, ensure_ascii=False)[:420],
            )
            record("N2 /api/ai/assist-capture/stream · 全局开 + 请求关", stream_off)

            # ====== 第 3 步：全局关 + 请求开 → 复审反例，useMemory:true 不得扩大授权 ======
            checker.check(
                "C0 全局关闭已持久化（服务端权威值）",
                settings_memory(False).get("longTermMemoryEnabled") is False
                and ok(client, "GET", "/api/settings/memory").get("longTermMemoryEnabled") is False,
                "PUT/GET /api/settings/memory",
            )

            CAPTURED.clear()
            status, gbody = client.post("/api/ai/assist-capture", {
                "message": "全局关闭后再问一次", "history": history, "useMemory": True,
            })
            goff = (gbody or {}).get("outbound") or {}
            ggate = gate_of(goff)
            checker.check(
                "C1 复审反例·全局关+请求开（JSON）：模型确实被调用，但 0 个记忆派生标记",
                status == 200 and len(CAPTURED) >= 1 and not leaked(CAPTURED),
                f"status={status} captured={len(CAPTURED)} {packets()}",
            )
            checker.check(
                "C1b 复审反例·响应如实：allowMemory=false / memoryDerivedSent=false",
                goff.get("allowMemory") is False and goff.get("memoryDerivedSent") is False
                and goff.get("memorySent") is False,
                json.dumps(goff, ensure_ascii=False)[:420],
            )
            checker.check(
                "C1c 复审反例·withheldReasons 如实写明明细：全局闸门关闭",
                "global_long_term_memory_disabled" in reasons_text(goff)
                and "memory_derived_history" in reasons_text(goff)
                and len((goff.get("history") or {}).get("withheld") or []) == 1,
                reasons_text(goff),
            )
            checker.check(
                "C1d 复审反例·闸门取值：global=false / request=true / allowed=false",
                ggate.get("global") is False and ggate.get("request") is True
                and ggate.get("allowed") is False
                and ggate.get("closed") == ["global_long_term_memory_disabled"],
                json.dumps(ggate, ensure_ascii=False)[:300],
            )
            checker.check(
                "C1e 连续性：全局关闭时验签的普通历史仍回传",
                (goff.get("history") or {}).get("forwarded") == 1
                and any(seed_message in e["raw"] for e in CAPTURED),
                packets(),
            )
            checker.check(
                "C1f 扣留不等于删除：全局关闭后记忆记录仍可读",
                any(m["id"] == memory["id"] for m in ok(client, "GET", "/api/memories")["items"]),
                "GET /api/memories",
            )
            record("C1 /api/ai/assist-capture · 全局关 + 请求开（复审反例）", goff)

            CAPTURED.clear()
            status, gstream_text = raw_post(client, "/api/ai/assist-capture/stream", {
                "message": "全局关闭后再流式问一次", "history": history, "useMemory": True,
            })
            gdone = next((data for name, data in sse_events(gstream_text) if name == "done"), None) or {}
            gstream = gdone.get("outbound") or {}
            checker.check(
                "C2 复审反例·全局关+请求开（SSE）：模型确实被调用，但 0 个记忆派生标记",
                status == 200 and len(CAPTURED) >= 1 and not leaked(CAPTURED),
                f"status={status} captured={len(CAPTURED)} sse={gstream_text[:100]!r} {packets()}",
            )
            checker.check(
                "C2b 复审反例·SSE done 事件同样如实（allowMemory=false / 全局闸门关闭）",
                gstream.get("allowMemory") is False
                and gstream.get("memoryDerivedSent") is False
                and gate_of(gstream).get("global") is False
                and "global_long_term_memory_disabled" in reasons_text(gstream),
                json.dumps(gstream, ensure_ascii=False)[:420],
            )
            record("C2 /api/ai/assist-capture/stream · 全局关 + 请求开（复审反例）", gstream)

            # ====== 第 4 步：全局关 + 请求关；无签名历史也不得回传 ======
            CAPTURED.clear()
            unsigned = [
                {"role": "user", "text": seed_message, "provenance": provenance.get("userMessage")},
                {"role": "assistant", "text": f"无签名历史：{MARK}"},
            ]
            status, dbody = client.post("/api/ai/assist-capture", {
                "message": "再确认一次", "history": unsigned, "useMemory": False,
            })
            doff = (dbody or {}).get("outbound") or {}
            dgate = gate_of(doff)
            checker.check(
                "C3 全局关+请求关（JSON）：0 个标记，且无签名历史被扣留",
                status == 200 and len(CAPTURED) >= 1 and not leaked(CAPTURED)
                and "unverified_history" in reasons_text(doff),
                f"status={status} {packets()} reasons={reasons_text(doff)}",
            )
            checker.check(
                "C3b 两道闸门同时关闭时逐层披露",
                dgate.get("global") is False and dgate.get("request") is False
                and dgate.get("allowed") is False
                and set(dgate.get("closed") or []) == {
                    "global_long_term_memory_disabled", "request_use_memory_false"},
                json.dumps(dgate, ensure_ascii=False)[:300],
            )
            record("C3 /api/ai/assist-capture · 全局关 + 请求关 + 无签名历史", doff)

            # ====== 第 5 步：失败分支不得报「已发送」（连接失败 / 上游无效） ======
            dead_port = free_port()
            ok(client, "PUT", "/api/settings/ai", {
                "name": "fixture", "baseUrl": f"http://127.0.0.1:{dead_port}/v1",
                "apiKey": "fixture-model-key", "modelId": "fixture", "allowLocal": True,
            })
            CAPTURED.clear()
            status, fail_body = client.post("/api/ai/assist-capture", {
                "message": "连接失败时的披露", "history": history, "useMemory": True,
            })
            fail_body = fail_body or {}
            fail_disc = fail_body.get("disclosure") or {}
            checker.check(
                "F1 连接失败（JSON）：0 个模型请求，且不得报「已发送」",
                status == 502 and len(CAPTURED) == 0
                and fail_disc.get("sent") is False
                and fail_disc.get("memoryDerivedSent") is False
                and fail_disc.get("stage") == "upstream_unreachable"
                and fail_body.get("outbound") is None,
                f"status={status} captured={len(CAPTURED)} body={json.dumps(fail_body, ensure_ascii=False)[:400]}",
            )
            record("F1 /api/ai/assist-capture · 连接失败", None,
                   {"disclosure": fail_disc, "status": status})

            CAPTURED.clear()
            status, fail_stream = raw_post(client, "/api/ai/assist-capture/stream", {
                "message": "连接失败时的流式披露", "history": history, "useMemory": True,
            })
            fail_event = next((data for name, data in sse_events(fail_stream) if name == "error"), None) or {}
            fail_sdisc = (fail_event or {}).get("disclosure") or {}
            checker.check(
                "F2 连接失败（SSE）：0 个模型请求，错误事件不报「已发送」",
                status == 200 and "event: done" not in fail_stream and len(CAPTURED) == 0
                and fail_sdisc.get("sent") is False
                and fail_sdisc.get("memoryDerivedSent") is False
                and fail_sdisc.get("stage") == "upstream_unreachable"
                and (fail_event or {}).get("outbound") is None,
                f"status={status} captured={len(CAPTURED)} event={json.dumps(fail_event, ensure_ascii=False)[:400]}",
            )
            record("F2 /api/ai/assist-capture/stream · 连接失败", None,
                   {"disclosure": fail_sdisc, "status": status})

            # ====== 第 6 步：上游无效（回了包但内容不可用）同样不得报已发送 ======
            class Broken(BaseHTTPRequestHandler):
                protocol_version = "HTTP/1.1"

                def log_message(self, *_args):
                    pass

                def do_POST(self):
                    length = int(self.headers.get("Content-Length") or 0)
                    raw = self.rfile.read(length).decode("utf-8", "replace")
                    CAPTURED.append({"path": self.path, "bytes": len(raw.encode()), "raw": raw,
                                     "user": "", "system": "", "stream": False})
                    out = json.dumps({"id": "broken", "object": "chat.completion", "created": 1,
                                      "model": "fixture", "choices": []}).encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json; charset=utf-8")
                    self.send_header("Content-Length", str(len(out)))
                    self.end_headers()
                    self.wfile.write(out)

            broken = StubServer(("127.0.0.1", 0), Broken)
            Thread(target=broken.serve_forever, daemon=True).start()
            ok(client, "PUT", "/api/settings/ai", {
                "name": "fixture", "baseUrl": f"http://127.0.0.1:{broken.server_port}/v1",
                "apiKey": "fixture-model-key", "modelId": "fixture", "allowLocal": True,
            })
            CAPTURED.clear()
            status, bad_body = client.post("/api/ai/assist-capture", {
                "message": "上游无效时的披露", "history": history, "useMemory": True,
            })
            bad_body = bad_body or {}
            bad_disc = bad_body.get("disclosure") or {}
            checker.check(
                "F3 上游无效（JSON）：收到 1 个无效包，响应不报「已发送」且记忆派生为 false",
                status == 502 and len(CAPTURED) == 1 and bad_disc.get("sent") is False
                and bad_disc.get("memoryDerivedSent") is False
                and bad_disc.get("stage") == "upstream_invalid"
                and bad_disc.get("upstreamDelivery") == "received",
                f"status={status} captured={len(CAPTURED)} body={json.dumps(bad_body, ensure_ascii=False)[:400]}",
            )
            record("F3 /api/ai/assist-capture · 上游无效", None,
                   {"disclosure": bad_disc, "status": status})
            broken.shutdown()

            # 服务端日志不得因越界初始化失败（fail-closed 守卫一旦触发，服务根本起不来）
            log = server.log_text()
            checker.check(
                "I1 服务端日志无测试隔离越界报错",
                "test-isolation" not in log and "拒绝启动" not in log,
                log[-400:],
            )
        finally:
            server.stop()
            stub.shutdown()

    after = repo_data_snapshot()
    checker.check(
        "I2 仓库真实 db/ 与 backups/ 未被触碰（大小与 mtime 完全一致）",
        before == after,
        "真实数据目录发生变化",
    )

    print("\n---- 逐通道捕获证据（脱敏） ----")
    print(json.dumps(EVIDENCE, ensure_ascii=False, indent=2))
    return checker.report("P0-01 assist 统一授权收口")


if __name__ == "__main__":
    sys.exit(0 if main() else 1)
