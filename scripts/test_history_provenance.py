"""P0-01A 历史消息来源丢失修复验收（TASK-009C-01B）。

缺陷（REAUDIT-009C-01 §3.3 第 1 条 / §3.2「旧工作区 assist」「工作区 respond」两行）：
开启记忆时 AI 生成含记忆的回答；**关闭记忆后**，`respond`、旧 assist JSON、旧 assist SSE
仍把这段回答当作「普通历史文本」回传给模型，而响应却报 allowMemory=false / memorySent=false。
旧 assist 路由只处理 message/history，无法落实 useMemory:false。

本脚本的验收口径（全部基于**真实 HTTP** + **本地模型协议捕获桩**）：
  1. 捕获桩记录**每一个**出站请求包（不是只看首包），断言里检查全部包。
  2. 先用「开启记忆」的一轮真实生成出含合成标记的回答，再把它当作历史，
     在**关闭记忆**后依次经 respond / assist JSON / assist SSE / 主题讨论 /
     规划历史 / 研究摘要 6 条通道继续对话 —— 标记不得出现在**任何**请求包里。
  3. 正例：合法开启记忆时历史连续性正常、记忆读取正常；
     并证明服务端签发的来源属性令牌能让「干净历史」在关闭记忆时继续回传。

合成标记只写进长期记忆（以及由它派生的回答），不写进念头原文/计划/主题，
因此它一旦出现在请求包里，就只能来自记忆或记忆派生的历史。

运行：
  python -u scripts/test_history_provenance.py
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
MARK = "ZXQ-HIST-7731"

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
    """按协议形状返回桩回答。含标记时「原样把记忆说出来」，复刻审计反例。"""
    combined = user_text + "\n" + system_text
    is_assist = "辅助记录伙伴" in system_text
    if is_assist:
        if MARK in combined:
            return f"助手回答：你的时钟方案是 {MARK}，用 HSE 外部晶振。"
        return "助手回答：明白了，请继续说。"
    if MARK in combined:
        return json.dumps(
            {"answer": f"你的方案是 {MARK}：时钟源固定使用 HSE，不用 HSI。", "sourceRefs": []},
            ensure_ascii=False,
        )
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
    env = {**os.environ, **TEST_OWNER_ENV, "HOST": "127.0.0.1", "PORT": str(port),
           "DATABASE_URL": str(Path(work) / "history.sqlite"),
           "SHINIAN_CONTROL_DB": str(Path(work) / "history-control.sqlite"),
           "SHINIAN_MASTER_KEY_FILE": str(Path(work) / "master.key"),
           "SHINIAN_RESOURCE_DIR": str(Path(work) / "files")}
    env.pop("SHINIAN_RESET_OWNER_PASSWORD", None)
    env["NO_PROXY"] = "127.0.0.1,localhost"
    env["no_proxy"] = "127.0.0.1,localhost"
    return env


class Server:
    def __init__(self, work):
        self.work = work
        self.proc = None
        self.log = None
        self.base = None
        self.client = None

    def start(self):
        port = free_port()
        self.log = (Path(self.work) / f"app-{port}.log").open("w+", encoding="utf-8")
        self.proc = subprocess.Popen(
            ["node", "--import", "tsx", "src/server/index.ts"], cwd=ROOT,
            env=server_env(self.work, port), stdout=self.log, stderr=subprocess.STDOUT,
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
    """把 SSE 文本解析成 {event: data} 列表。"""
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
    """所有捕获到的请求包里出现了合成标记（记忆侧标记不允许出现在其中）。"""
    return [entry for entry in entries if MARK in entry["raw"]]


# 逐通道证据（脱敏：只记路径 / 字节数 / 是否含标记 / 历史判定，不打印正文）
EVIDENCE: list = []


def record_evidence(label, outbound=None):
    EVIDENCE.append({
        "channel": label,
        "packets": [{"path": e["path"], "bytes": e["bytes"], "markInPrompt": MARK in e["raw"]}
                    for e in CAPTURED],
        "outbound": ({
            "allowMemory": (outbound or {}).get("allowMemory"),
            "memorySent": (outbound or {}).get("memorySent"),
            "memoryDerivedSent": (outbound or {}).get("memoryDerivedSent"),
            "history": {
                "received": ((outbound or {}).get("history") or {}).get("received"),
                "forwarded": ((outbound or {}).get("history") or {}).get("forwarded"),
                "sources": ((outbound or {}).get("history") or {}).get("sources"),
                "withheldReasons": [w.get("reason") for w in
                                    (((outbound or {}).get("history") or {}).get("withheld") or [])],
            },
        } if outbound else None),
    })


def brief(entries, limit=3):
    out = []
    for entry in entries[:limit]:
        out.append({
            "path": entry["path"], "bytes": entry["bytes"],
            "hasMark": MARK in entry["raw"],
            "userHead": entry["user"][:100].replace(MARK, "<REDACTED>"),
        })
    return json.dumps(out, ensure_ascii=False)[:600]


def all_bodies_contain(entries, needle):
    return any(needle in entry["raw"] for entry in entries)


def main():
    checker = Checker()
    with TemporaryDirectory(prefix="shinian-history-test-") as work:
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
            # 合成标记只写进长期记忆；念头/主题/计划正文都不含它。
            cap = ok(client, "POST", "/api/captures", {
                "rawText": "记录：STM32 项目在调试时钟配置",
            })["capture"]
            ref = f"capture:{cap['id']}"
            topic = ok(client, "POST", "/api/topics", {
                "title": "STM32 时钟", "operationId": "hp-t1", "captureIds": [cap["id"]],
            })["topic"]
            plan = ok(client, "POST", "/api/plans", {
                "content": {"title": "时钟配置", "goal": "跑通 HSE",
                            "steps": [{"id": "hse", "title": "改晶振配置"}]},
                "topicId": topic["id"], "operationId": "hp-p1",
            })["plan"]
            memory = ok(client, "POST", "/api/memories", {
                "kind": "decision",
                "content": f"{MARK} 已确认决定：时钟源固定使用 HSE，不用 HSI",
                "sourceRef": ref, "title": "时钟源决定",
                "scope": "topic", "topicId": topic["id"],
            })["memory"]
            memory_ref = f"memory:{memory['id']}"

            # ============ 第 1 步：开启记忆，生成一条「含记忆的回答」 ============
            # 用户显式选择这条记忆（与服务端自动检索等价：记忆进入出站载荷）。
            CAPTURED.clear()
            on = ok(client, "POST", "/api/ai/respond", {
                "mode": "discuss", "input": "我的时钟方案是什么？",
                "refs": [memory_ref], "useMemory": True,
            })
            memory_answer = str(on.get("answer") or "")
            checker.check(
                "T0 正例·开启记忆：记忆真实进入出站载荷，回答里带合成标记",
                MARK in memory_answer and len(CAPTURED) >= 1
                and all_bodies_contain(CAPTURED, MARK)
                and all_bodies_contain(CAPTURED, memory_ref),
                f"answer={memory_answer[:80]!r} captured={len(CAPTURED)} {brief(CAPTURED)}",
            )
            checker.check(
                "T0b 正例·来源可用：关闭记忆不得删除用户已有记忆记录（只是不回传）",
                any(m["id"] == memory["id"] for m in ok(client, "GET", "/api/memories")["items"]),
                "记忆条应仍然存在",
            )

            history = [
                {"role": "user", "text": "我的时钟方案是什么？"},
                {"role": "assistant", "text": memory_answer},
            ]

            # ============ 第 2 步：关闭记忆，6 条通道继续对话 ============
            # 2.1 respond（工作区）
            CAPTURED.clear()
            status, payload = client.post("/api/ai/respond", {
                "mode": "discuss", "input": "那下一步怎么走？", "history": history, "useMemory": False,
            })
            checker.check(
                "N1 respond（关闭记忆）所有请求包里都没有历史中的记忆派生标记",
                status == 200 and len(CAPTURED) >= 1 and not leaked(CAPTURED),
                f"status={status} captured={len(CAPTURED)} {brief(CAPTURED)} "
                f"{json.dumps(payload, ensure_ascii=False)[:200]}",
            )
            record_evidence("N1 respond / mode=discuss / useMemory=false")

            # 2.2 旧 assist JSON
            CAPTURED.clear()
            status, assist_json = client.post("/api/ai/assist-capture", {
                "message": "接着刚才的说", "history": history, "useMemory": False,
            })
            outbound = (assist_json or {}).get("outbound") or {}
            checker.check(
                "N2 旧 assist JSON（关闭记忆）所有请求包里都没有该标记",
                status == 200 and len(CAPTURED) >= 1 and not leaked(CAPTURED),
                f"status={status} captured={len(CAPTURED)} {brief(CAPTURED)} "
                f"{json.dumps(assist_json, ensure_ascii=False)[:260]}",
            )
            checker.check(
                "N2b assist JSON 如实回报：allowMemory=false、memorySent=false、"
                "memoryDerivedSent=false，且历史被扣留（不谎报已发送）",
                outbound.get("allowMemory") is False and outbound.get("memorySent") is False
                and outbound.get("memoryDerivedSent") is False
                and (outbound.get("history") or {}).get("forwarded") == 0
                and len((outbound.get("history") or {}).get("withheld") or []) == 2,
                json.dumps(outbound, ensure_ascii=False)[:420],
            )
            record_evidence("N2 /api/ai/assist-capture (JSON) / useMemory=false", outbound)

            # 2.3 旧 assist SSE
            CAPTURED.clear()
            status, stream_text = raw_post(client, "/api/ai/assist-capture/stream", {
                "message": "再讲一遍刚才的方案", "history": history, "useMemory": False,
            })
            done = next((data for name, data in sse_events(stream_text) if name == "done"), None) or {}
            stream_outbound = done.get("outbound") or {}
            checker.check(
                "N3 旧 assist SSE（关闭记忆）所有请求包里都没有该标记",
                status == 200 and "event: done" in stream_text and len(CAPTURED) >= 1
                and not leaked(CAPTURED),
                f"status={status} captured={len(CAPTURED)} sse={stream_text[:120]} {brief(CAPTURED)}",
            )
            checker.check(
                "N3b assist SSE 的 done 事件同样如实回报 allowMemory/memoryDerivedSent",
                stream_outbound.get("allowMemory") is False
                and stream_outbound.get("memoryDerivedSent") is False
                and (stream_outbound.get("history") or {}).get("forwarded") == 0,
                json.dumps(stream_outbound, ensure_ascii=False)[:420],
            )
            record_evidence("N3 /api/ai/assist-capture/stream (SSE) / useMemory=false", stream_outbound)

            # 2.4 主题讨论（respond + topicId）
            CAPTURED.clear()
            status, payload = client.post("/api/ai/respond", {
                "mode": "discuss", "input": "这个主题接下来该怎么走？",
                "topicId": topic["id"], "history": history, "useMemory": False,
            })
            checker.check(
                "N4 主题讨论（关闭记忆）所有请求包里都没有该标记，主题/计划业务来源照常发送",
                status == 200 and len(CAPTURED) >= 1 and not leaked(CAPTURED)
                and any(f"topic:{topic['id']}" in entry["raw"] for entry in CAPTURED),
                f"status={status} captured={len(CAPTURED)} {brief(CAPTURED)}",
            )
            record_evidence("N4 respond / topicId 主题讨论 / useMemory=false")

            # 2.5 规划历史（respond + planId，历史里混入一份普通计划草案文本）
            plan_history_text = "规划草案：标题 时钟配置；步骤 hse 改晶振配置"
            plan_history = [
                {"role": "assistant", "text": plan_history_text},
                {"role": "assistant", "text": memory_answer},
            ]
            CAPTURED.clear()
            status, payload = client.post("/api/ai/respond", {
                "mode": "explore", "input": "按计划下一步做什么？",
                "topicId": topic["id"], "planId": plan["id"],
                "history": plan_history, "useMemory": False,
            })
            payload_text = json.dumps(payload, ensure_ascii=False)
            checker.check(
                "N5 规划历史（关闭记忆）所有请求包里都没有该标记",
                status == 200 and len(CAPTURED) >= 1 and not leaked(CAPTURED),
                f"status={status} captured={len(CAPTURED)} {brief(CAPTURED)} {payload_text[:200]}",
            )
            record_evidence("N5 respond / planId 规划历史 / useMemory=false")

            # 2.6 研究摘要（respond 里带一段由记忆派生的研究摘要历史）
            research_history = [{"role": "assistant", "text": "研究摘要：" + memory_answer}]
            CAPTURED.clear()
            status, payload = client.post("/api/ai/respond", {
                "mode": "explore", "input": "就这个研究方向再深入一点",
                "topicId": topic["id"], "history": research_history, "useMemory": False,
            })
            checker.check(
                "N6 研究摘要（关闭记忆）所有请求包里都没有该标记",
                status == 200 and len(CAPTURED) >= 1 and not leaked(CAPTURED),
                f"status={status} captured={len(CAPTURED)} {brief(CAPTURED)} "
                f"{json.dumps(payload, ensure_ascii=False)[:200]}",
            )
            record_evidence("N6 respond / 研究摘要历史 / useMemory=false")

            # ============ 第 3 步：正例 —— 合法开启记忆 + 来源属性令牌 ============
            # 3.1 开启记忆时历史连续性正常（记忆派生历史可以回传，并如实声明）
            CAPTURED.clear()
            status, assist_on = client.post("/api/ai/assist-capture", {
                "message": "接着刚才的说", "history": history, "useMemory": True,
            })
            on_outbound = (assist_on or {}).get("outbound") or {}
            checker.check(
                "P1 正例·开启记忆：记忆派生历史照常回传，历史连续性不断",
                status == 200 and all_bodies_contain(CAPTURED, MARK)
                and (on_outbound.get("history") or {}).get("forwarded") == 2,
                f"status={status} {brief(CAPTURED)} {json.dumps(on_outbound, ensure_ascii=False)[:300]}",
            )
            checker.check(
                "P1b 正例·开启记忆：如实回报 allowMemory=true / memoryDerivedSent=true（不谎报）",
                on_outbound.get("allowMemory") is True and on_outbound.get("memoryDerivedSent") is True,
                json.dumps(on_outbound, ensure_ascii=False)[:300],
            )
            record_evidence("P1 assist JSON / useMemory=true（合法正例）", on_outbound)

            # 3.2 关闭记忆 + 干净历史：服务端签发令牌后连续性仍然正常
            CAPTURED.clear()
            clean = client.post("/api/ai/assist-capture", {
                "message": "先随便聊一句", "useMemory": False,
            })
            clean_reply = str((clean[1] or {}).get("reply") or "")
            clean_token = (((clean[1] or {}).get("provenance") or {}).get("reply"))
            checker.check(
                "P2 正例·关闭记忆时服务端为回答签发来源属性令牌",
                clean[0] == 200 and isinstance(clean_token, str) and clean_token.startswith("hp1.")
                and "provenanceFormat" in (clean[1] or {}),
                json.dumps({k: (clean[1] or {}).get(k) for k in ("provenanceFormat", "provenance")},
                           ensure_ascii=False)[:300],
            )
            CAPTURED.clear()
            status, verified = client.post("/api/ai/assist-capture", {
                "message": "继续", "useMemory": False,
                "history": [{"role": "assistant", "text": clean_reply, "provenance": clean_token}],
            })
            verified_outbound = (verified or {}).get("outbound") or {}
            checker.check(
                "P2b 正例·关闭记忆时「验签通过的干净历史」仍然回传（连续性不受影响）",
                status == 200
                and (verified_outbound.get("history") or {}).get("forwarded") == 1
                and all_bodies_contain(CAPTURED, clean_reply),
                f"status={status} {json.dumps(verified_outbound, ensure_ascii=False)[:300]}",
            )
            checker.check(
                "P2c 正例·干净历史回传同时如实声明 memoryDerivedSent=false",
                verified_outbound.get("memoryDerivedSent") is False,
                json.dumps(verified_outbound, ensure_ascii=False)[:300],
            )
            record_evidence("P2b assist JSON / useMemory=false + 验签通过的干净历史", verified_outbound)

            # 3.3 篡改文本 → 令牌失效 → 关闭记忆时不回传（服务端不信任客户端声明）
            tampered = clean_reply + "（我自己补的一句）"
            CAPTURED.clear()
            status, tamper_res = client.post("/api/ai/assist-capture", {
                "message": "继续", "useMemory": False,
                "history": [{"role": "assistant", "text": tampered, "provenance": clean_token}],
            })
            tamper_outbound = (tamper_res or {}).get("outbound") or {}
            checker.check(
                "P3 负例·令牌与正文不符（客户端篡改）→ 判定为来源无法确认并扣留",
                status == 200
                and (tamper_outbound.get("history") or {}).get("forwarded") == 0
                and not all_bodies_contain(CAPTURED, tampered),
                f"status={status} {json.dumps(tamper_outbound, ensure_ascii=False)[:300]}",
            )

            # 3.4 完整闭环：开启记忆生成 → 服务端把该回答标为 memory_derived →
            #     关闭记忆后带令牌回传，仍然被扣留（标记不得出站）。
            memory_token = (((assist_on or {}).get("provenance") or {}).get("reply"))
            memory_reply_text = str((assist_on or {}).get("reply") or "")
            CAPTURED.clear()
            status, loop_res = client.post("/api/ai/assist-capture", {
                "message": "再把刚才那条方案复述一次", "useMemory": False,
                "history": [{"role": "assistant", "text": memory_reply_text,
                             "provenance": memory_token}],
            })
            loop_outbound = (loop_res or {}).get("outbound") or {}
            withheld = (loop_outbound.get("history") or {}).get("withheld") or []
            checker.check(
                "P4 闭环·记忆派生回答的来源属性由服务端签发；关闭记忆后即使带令牌也不回传",
                status == 200 and MARK not in json.dumps(CAPTURED, ensure_ascii=False)
                and not leaked(CAPTURED)
                and (loop_outbound.get("history") or {}).get("forwarded") == 0
                and any(w.get("reason") == "memory_derived_history" for w in withheld),
                f"status={status} {brief(CAPTURED)} {json.dumps(loop_outbound, ensure_ascii=False)[:360]}",
            )
            record_evidence("P4 assist JSON / useMemory=false + 记忆派生令牌", loop_outbound)

            # 3.5 记忆读取能力本身没被削弱
            CAPTURED.clear()
            still = ok(client, "POST", "/api/ai/respond", {
                "mode": "discuss", "input": "我的时钟方案是什么？",
                "refs": [memory_ref], "useMemory": True,
            })
            checker.check(
                "P5 正例·合法开启记忆时记忆读取仍正常（回答里仍有标记）",
                MARK in str(still.get("answer") or "") and all_bodies_contain(CAPTURED, MARK),
                f"answer={str(still.get('answer') or '')[:60]!r}",
            )

            # 服务端日志：必须记录历史扣留（结构化，不含正文）
            log = server.log_text()
            checker.check(
                "P6 服务端日志记录了历史来源判定（含扣留理由），且不含个人正文",
                "[outbound]" in log and "unverified_history" in log
                and "memory_derived_history" in log and MARK not in log,
                log[-300:],
            )

            # ===== 证据汇总（脱敏：路径 / 字节数 / 是否含标记 / 历史判定） =====
            print("\n===== 捕获到的出站请求包证据（本地模型协议桩，逐个包记录）=====")
            for item in EVIDENCE:
                print(json.dumps(item, ensure_ascii=False))
        finally:
            server.stop()
            stub.shutdown()
            stub.server_close()
    return checker


if __name__ == "__main__":
    try:
        result = main()
    except AssertionError as exc:
        print(f"FAIL {exc}")
        sys.exit(1)
    okall = result.report("P0-01A 历史来源属性")
    sys.exit(0 if okall else 1)
