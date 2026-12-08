"""TASK-009C-01D 缺陷 D + 缺陷 F 验收（自动历史来源验证 / 旧调用链来源声明）。

缺陷 D（复审已证实）：默认页面规划草案路径已修，但**等价 API 入口仍有漏洞**——
`promptSource='discussion'` 且只把此前助手回答塞在 `prompt` 里、**不提供可信 history** 时，
后端仍把它当普通输入发送出去。

缺陷 F：旧周期回顾（`reviewAi.generateReview`）、旧 GitHub 研究
（`researchService.generateComparison`）把自由文本业务资料直接发给模型，
**没有任何结构化来源声明** —— 一条无法验证授权的自动出站旁路。

本脚本全部用「临时根 + 独立双库 / 资源目录 / 主密钥 / 备份目录 + 随机端口 + 本地模型捕获桩」，
按 `src/db/db.ts` 新的 fail-closed 隔离要求显式给出五个路径，并剥离可能继承的
`SHINIAN_TENANT_DB` 等变量。断言一律看**捕获桩收到的完整请求包**与**服务端拒绝码**，
不看中间变量。

运行：
  python -u scripts/test_auto_history.py
"""
import json
import os
import socket
import sqlite3
import subprocess
import sys
import time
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

# 合成标记：只写进长期记忆（或刻意写进记录正文做负例），不写进任何正常输入。
MARK_MEM = "ZXQ-AUTO-MEM-9101"
AUTO_USER_TEXT = "基于刚才的讨论，给我一份可执行的计划草案"
AUTO_ASSIST_REPLY = "助手回答：AUTO-HIST-OK 请继续说。"
RESEARCH_SENTINEL = "ZXQ-RESEARCH-EXCERPT-9201"
MEM_MARKER_TEXT = '{"section":"memory","note":"synthetic-marker"}'

# ---- 本地模型协议捕获桩：记录**每一个**出站请求包 ------------------------------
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
    """按协议形状返回桩回答；只认结构，不认内容。"""
    combined = user_text + "\n" + system_text
    if "制定可编辑规划草案" in combined:
        return json.dumps(
            {"title": "桩草案", "goal": "桩目标", "steps": [{"id": "hse", "title": "改晶振配置"}]},
            ensure_ascii=False,
        )
    if "请回顾下面这段时间里用户真实记录的" in user_text:
        return json.dumps({
            "overview": "本次范围内记录不足，无法形成可靠回顾。",
            "attempts": [], "observations": [], "connections": [], "experiences": [],
            "uncertainties": [], "insufficientData": True, "dataNotes": None,
        }, ensure_ascii=False)
    if "辅助记录伙伴" in system_text:
        return AUTO_ASSIST_REPLY
    # 旧 GitHub 研究的综合（形状不追求成功，捕获包才是断言对象）
    return json.dumps({
        "overview": "桩研究结论。",
        "comparison": [],
        "experiment": {"title": "桩小实验", "steps": ["跑一次"]},
        "citations": [],
    }, ensure_ascii=False)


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
        CAPTURED.append({"path": self.path, "bytes": len(raw.encode()), "raw": raw,
                         "user": user, "system": system, "stream": bool(body.get("stream"))})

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


# 测试隔离：src/db/db.ts 要求 SHINIAN_TEST_ROOT + 五个路径全部显式且落在根内。
ISOLATED_VARS = (
    "SHINIAN_TEST_ROOT", "SHINIAN_CONTROL_DB", "SHINIAN_TENANT_DB", "DATABASE_URL",
    "SHINIAN_RESOURCE_DIR", "SHINIAN_MASTER_KEY_FILE", "SHINIAN_BACKUP_DIR",
)


def paths_of(work: Path):
    return {
        "SHINIAN_TEST_ROOT": str(work),
        "SHINIAN_CONTROL_DB": str(work / "control.sqlite"),
        "SHINIAN_TENANT_DB": str(work / "tenant.sqlite"),
        "SHINIAN_RESOURCE_DIR": str(work / "files"),
        "SHINIAN_MASTER_KEY_FILE": str(work / "master.key"),
        "SHINIAN_BACKUP_DIR": str(work / "backups"),
    }


def server_env(work: Path, port: int):
    env = {k: v for k, v in os.environ.items() if k not in ISOLATED_VARS}
    env.update(TEST_OWNER_ENV)
    env.update({"HOST": "127.0.0.1", "PORT": str(port)})
    env.update(paths_of(work))
    env.pop("SHINIAN_RESET_OWNER_PASSWORD", None)
    env["NO_PROXY"] = "127.0.0.1,localhost"
    env["no_proxy"] = "127.0.0.1,localhost"
    return env


class Server:
    def __init__(self, work: Path):
        self.work = work
        self.proc = None
        self.log = None
        self.client = None

    def start(self):
        port = free_port()
        self.log = (self.work / f"app-{port}.log").open("w+", encoding="utf-8")
        self.proc = subprocess.Popen(
            ["node", "--import", "tsx", "src/server/index.ts"], cwd=ROOT,
            env=server_env(self.work, port), stdout=self.log, stderr=subprocess.STDOUT,
        )
        self.client = Client(f"http://127.0.0.1:{port}")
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


def brief(entries, limit=2):
    out = []
    for entry in entries[:limit]:
        out.append({"path": entry["path"], "bytes": entry["bytes"],
                    "userHead": entry["user"][:110]})
    return json.dumps(out, ensure_ascii=False)[:520]


def contains(entries, needle):
    return any(needle in entry["raw"] for entry in entries)


def wait_review(client, review_id, want=("succeeded", "failed", "cancelled", "interrupted"), tries=200):
    status = None
    for _ in range(tries):
        detail = ok(client, "GET", f"/api/reviews/{review_id}")
        status = (detail.get("review") or {}).get("status")
        if status in want:
            return status, detail.get("review") or {}
        sleep(0.1)
    return status, {}


def wait_until(predicate, tries=300, delay=0.1):
    """等到某个「服务端已产生的可观测事实」成立（后台任务：setImmediate 之后才跑）。"""
    for _ in range(tries):
        if predicate():
            return True
        sleep(delay)
    return False


def seed_research(work: Path, capture_id: str, capture_text: str, excerpt: str, suffix: str) -> str:
    """直接插入一条「已获取资料、生成失败」的研究，用于走 retry→generate 的真实生成链路。

    只写入本次临时根内的租户库，不触碰仓库 db/。
    """
    run_id = f"res-auto-{suffix}"
    now = int(time.time() * 1000)
    conn = sqlite3.connect(str(work / "tenant.sqlite"))
    try:
        conn.execute(
            """INSERT INTO research_runs
               (id, capture_id, capture_revision, capture_text, question, constraints_json,
                search_mode, search_query, repo_inputs_json, status, limits_json,
                candidates_json, selected_candidate_ids_json, sent_source_ids_json, result_json,
                model_id, usage_json, duration_ms, stats_json, error_code, error_detail,
                failed_json, operation_id, operation_fingerprint, context_token, revision,
                saved_at, created_at, updated_at, finished_at)
               VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
            (
                run_id, capture_id, 1, capture_text, "这个方向该怎么做？", "{}",
                "repositories", None, json.dumps(["demo/repo"]), "failed", "{}",
                None, json.dumps(["demo/repo"]), None, None,
                "fixture", None, None, None, "ai_failed", "桩：生成失败待重试",
                json.dumps([]), f"op-{suffix}", "fp", "tok", 1,
                None, now, now, now,
            ),
        )
        conn.execute(
            """INSERT INTO research_sources
               (id, research_id, source_key, repo_id, repo_full_name, kind, url, file_path,
                ref_name, commit_sha, excerpt, fetched_at, status, error_code, error_detail)
               VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
            (f"srcrow-{suffix}", run_id, "src-1", "1", "demo/repo", "readme",
             "https://github.com/demo/repo", "README.md", "main", "abc123",
             excerpt, now, "ok", None, None),
        )
        conn.commit()
    finally:
        conn.close()
    return run_id


def main():
    checker = Checker()
    with TemporaryDirectory(prefix="shinian-auto-history-") as workdir:
        work = Path(workdir)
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
            cap = ok(client, "POST", "/api/captures", {"rawText": "记录：STM32 时钟配置调试"})["capture"]
            ref = f"capture:{cap['id']}"
            topic = ok(client, "POST", "/api/topics", {
                "title": "STM32 时钟", "operationId": "ah-t1", "captureIds": [cap["id"]],
            })["topic"]
            ok(client, "POST", "/api/memories", {
                "kind": "decision", "content": f"{MARK_MEM} 已确认决定：时钟源固定使用 HSE",
                "sourceRef": ref, "title": "时钟源决定", "scope": "topic", "topicId": topic["id"],
            })

            # ---------- 取服务端真实签发的来源属性令牌（不自己造签名） ----------
            CAPTURED.clear()
            token_res = ok(client, "POST", "/api/ai/assist-capture", {
                "message": AUTO_USER_TEXT, "useMemory": False,
            })
            provenance = token_res.get("provenance") or {}
            user_token = provenance.get("userMessage")
            assistant_token = provenance.get("reply")
            checker.check(
                "T0 前置：服务端为「用户输入」与「助手回答」签发来源属性令牌",
                isinstance(user_token, str) and user_token.startswith("hp1.")
                and isinstance(assistant_token, str) and assistant_token.startswith("hp1.")
                and (token_res.get("reply") or "") == AUTO_ASSIST_REPLY,
                json.dumps({"format": provenance.get("format"),
                            "hasUser": bool(user_token), "hasReply": bool(assistant_token),
                            "reply": (token_res.get("reply") or "")[:40]}, ensure_ascii=False),
            )
            VERIFIED_HISTORY = [
                {"role": "user", "text": AUTO_USER_TEXT, "provenance": user_token},
                {"role": "assistant", "text": AUTO_ASSIST_REPLY, "provenance": assistant_token},
            ]

            def draft(body, expect=(200, 201)):
                return client.post("/api/ai/plan-drafts", body)

            # ================= D1：discussion 缺历史凭据 → 拒绝，模型接收 0 =================
            CAPTURED.clear()
            status, payload = draft({
                "prompt": f"把刚才讨论里的这段内容整理成计划：{AUTO_ASSIST_REPLY}",
                "promptSource": "discussion", "operationId": "ah-d1",
            })
            checker.check(
                "D1 promptSource=discussion 且没有任何 history → 400 拒绝，模型接收 0",
                status == 400 and (payload or {}).get("error") == "history_source_not_authorized"
                and (payload or {}).get("reason") == "automatic_source_requires_verified_history"
                and (payload or {}).get("promptSource") == "discussion"
                and len(CAPTURED) == 0,
                f"status={status} captured={len(CAPTURED)} "
                f"{json.dumps(payload, ensure_ascii=False)[:260]}",
            )
            record("D1 无凭据的自动来源（应拒发）", AUTO_ASSIST_REPLY)

            # ================= D2：discussion 带篡改凭据 → 拒绝/扣留，内容不发送 =================
            tampered = AUTO_ASSIST_REPLY + "（我另外补的一段）"
            CAPTURED.clear()
            status, payload = draft({
                "prompt": f"把刚才讨论里的这段内容整理成计划：{tampered}",
                "promptSource": "discussion", "operationId": "ah-d2",
                "history": [{"role": "assistant", "text": tampered, "provenance": assistant_token}],
            })
            checker.check(
                "D2 promptSource=discussion + 篡改凭据 → 拒绝，违规内容不进入任何请求包",
                status == 400 and (payload or {}).get("error") == "history_source_not_authorized"
                and (payload or {}).get("reason") == "unverified_history"
                and (payload or {}).get("withheld") == 1
                and len(CAPTURED) == 0 and not contains(CAPTURED, "我另外补的一段"),
                f"status={status} captured={len(CAPTURED)} "
                f"{json.dumps(payload, ensure_ascii=False)[:300]} {brief(CAPTURED)}",
            )

            # ================= D3：discussion 带合法历史 → 正常生成草案（201） =================
            CAPTURED.clear()
            status, payload = draft({
                "prompt": "把刚才讨论里的内容整理成可执行计划",
                "promptSource": "discussion", "operationId": "ah-d3",
                "topicId": topic["id"], "history": VERIFIED_HISTORY,
            })
            checker.check(
                "D3 promptSource=discussion + 已验签历史 → 201，且历史确实进入请求包",
                status in (200, 201) and len(CAPTURED) == 1
                and contains(CAPTURED, "AUTO-HIST-OK")
                and not contains(CAPTURED, MARK_MEM),
                f"status={status} captured={len(CAPTURED)} "
                f"{json.dumps(payload, ensure_ascii=False)[:200]} {brief(CAPTURED)}",
            )
            record("D3 已验签历史（应发送）", "AUTO-HIST-OK")

            # ================= D4：全局记忆开 + 无签名历史 → 自动历史仍不得发送 =================
            mem_on = ok(client, "PUT", "/api/settings/memory", {"longTermMemoryEnabled": True})
            CAPTURED.clear()
            status, payload = draft({
                "prompt": f"按刚才的讨论制定计划：{AUTO_ASSIST_REPLY}",
                "promptSource": "discussion", "operationId": "ah-d4",
                "history": [{"role": "assistant", "text": AUTO_ASSIST_REPLY}],
            })
            checker.check(
                "D4 全局记忆开启 + 历史无签名 → 400，自动助手历史不发送（接收 0）",
                (mem_on or {}).get("longTermMemoryEnabled") is True
                and status == 400 and (payload or {}).get("reason") == "unverified_history"
                and len(CAPTURED) == 0,
                f"globalMemory={json.dumps(mem_on, ensure_ascii=False)[:120]} status={status} "
                f"captured={len(CAPTURED)} {json.dumps(payload, ensure_ascii=False)[:240]}",
            )

            # D4b：记忆派生令牌（全局开、由含记忆上下文生成）在草案链路仍被拒
            CAPTURED.clear()
            derived = ok(client, "POST", "/api/ai/assist-capture", {
                "message": "再复述一下刚才那条方案", "useMemory": True,
                "history": [{"role": "assistant", "text": f"方案是 {MARK_MEM}"}],
            })
            derived_token = ((derived.get("provenance") or {}).get("reply"))
            derived_text = derived.get("reply") or ""
            CAPTURED.clear()
            status, payload = draft({
                "prompt": "把刚才那段内容整理成计划",
                "promptSource": "discussion", "operationId": "ah-d4b",
                "history": [{"role": "assistant", "text": derived_text, "provenance": derived_token}],
            })
            checker.check(
                "D4b 记忆派生的自动历史（服务端签发 memory_derived）→ 草案链路拒绝且不发送",
                status == 400 and (payload or {}).get("reason") == "memory_derived_history"
                and len(CAPTURED) == 0 and not contains(CAPTURED, MARK_MEM),
                f"status={status} captured={len(CAPTURED)} "
                f"token={(derived_token or '')[:12]!r} reply={derived_text[:40]!r} "
                f"derivedOutbound={json.dumps(derived.get('outbound') or {}, ensure_ascii=False)[:220]} "
                f"log={[ln for ln in server.log_text().splitlines() if 'withheldReasons' in ln][-1:]} "
                f"{(json.dumps(payload, ensure_ascii=False))[:220]}",
            )

            # ================= D5：关闭记忆时合法普通历史仍可用 =================
            mem_off = ok(client, "PUT", "/api/settings/memory", {"longTermMemoryEnabled": False})
            CAPTURED.clear()
            status, payload = draft({
                "prompt": "基于上面的对话制定下一步计划",
                "promptSource": "discussion", "operationId": "ah-d5",
                "history": VERIFIED_HISTORY,
            })
            checker.check(
                "D5 关闭全局记忆时，已验签的普通历史仍可用（201，历史在包内）",
                (mem_off or {}).get("longTermMemoryEnabled") is False
                and status in (200, 201) and len(CAPTURED) == 1
                and contains(CAPTURED, "AUTO-HIST-OK") and not contains(CAPTURED, MARK_MEM),
                f"globalMemory={json.dumps(mem_off, ensure_ascii=False)[:80]} status={status} "
                f"captured={len(CAPTURED)} {brief(CAPTURED)}",
            )
            record("D5 关闭记忆 + 已验签历史", "AUTO-HIST-OK")

            # ================= D6：直接用户输入功能正常 =================
            CAPTURED.clear()
            status, payload = draft({
                "prompt": "给我一份三天的 STM32 时钟调试计划",
                "promptSource": "user", "operationId": "ah-d6", "topicId": topic["id"],
            })
            checker.check(
                "D6 直接用户输入（promptSource=user，无 history）→ 201 正常生成",
                status in (200, 201) and len(CAPTURED) == 1
                and contains(CAPTURED, "三天的 STM32 时钟调试计划"),
                f"status={status} captured={len(CAPTURED)} "
                f"{json.dumps(payload, ensure_ascii=False)[:180]} {brief(CAPTURED)}",
            )
            record("D6 直接用户输入", "三天的 STM32 时钟调试计划")

            # 省略 promptSource 的旧客户端 = 用户输入（不得因缺 history 被误杀）
            CAPTURED.clear()
            status, _payload = draft({
                "prompt": "再给我一份两天的计划", "operationId": "ah-d6b",
            })
            checker.check(
                "D6b 省略 promptSource（旧客户端语义=用户输入）仍正常生成",
                status in (200, 201) and len(CAPTURED) == 1,
                f"status={status} captured={len(CAPTURED)}",
            )

            # 其他自动来源同样要求凭据（研究摘要 / 既有草案 / 工具结果）
            others = []
            for idx, source in enumerate(("research", "draft", "tool")):
                st, pl = draft({
                    "prompt": "把这个自动内容整理成计划",
                    "promptSource": source, "operationId": f"ah-auto-{idx}",
                })
                others.append((source, st, (pl or {}).get("error")))
            checker.check(
                "D7 研究摘要/既有草案/工具结果三种自动来源缺凭据一律拒绝",
                all(st == 400 and err == "history_source_not_authorized" for _s, st, err in others),
                json.dumps(others, ensure_ascii=False),
            )

            # ================= F1：旧周期回顾接入来源声明后仍能正常生成 =================
            now_ms = int(time.time() * 1000)
            review_range = {"from": now_ms - 7 * 86400_000, "to": now_ms + 3600_000,
                            "timezone": "Asia/Shanghai"}
            keys = [ref]
            preview = ok(client, "POST", "/api/review/preview", {
                **review_range, "includeKeys": keys,
            })
            CAPTURED.clear()
            created = ok(client, "POST", "/api/reviews", {
                **review_range, "includeKeys": keys, "operationId": "ah-f1",
                "contextToken": preview["contextToken"],
            })
            review_status, review_row = wait_review(client, created["review"]["id"])
            checker.check(
                "F1 旧周期回顾（已接入来源声明）正常出站 1 包，包内不含记忆标记",
                review_status == "succeeded" and len(CAPTURED) == 1
                and contains(CAPTURED, "STM32 时钟配置调试") and not contains(CAPTURED, MARK_MEM),
                f"status={review_status} captured={len(CAPTURED)} {brief(CAPTURED)} "
                f"{json.dumps(review_row, ensure_ascii=False)[:160]}",
            )
            record("F1 reviewAi.generateReview（正常出站）", "STM32 时钟配置调试")

            # ================= F2：带结构化记忆标记的记录 → 声明生效、拒发（0 包） =================
            marker_cap = ok(client, "POST", "/api/captures", {
                "rawText": MEM_MARKER_TEXT,
            })["capture"]
            marker_key = f"capture:{marker_cap['id']}"
            preview2 = ok(client, "POST", "/api/review/preview", {
                **review_range, "includeKeys": [marker_key],
            })
            log_before = server.log_text()
            CAPTURED.clear()
            created2 = ok(client, "POST", "/api/reviews", {
                **review_range, "includeKeys": [marker_key], "operationId": "ah-f2",
                "contextToken": preview2["contextToken"],
            })
            status2, _row2 = wait_review(client, created2["review"]["id"])
            log_after = server.log_text()
            new_log = log_after[len(log_before):]
            checker.check(
                "F2 回顾载荷含 memory 结构标记 → 出站门禁拒发（0 包），"
                "且拒绝码来自**声明不符**（outbound_memory_denied）而非「无声明」",
                status2 == "failed" and len(CAPTURED) == 0
                and "outbound_memory_denied" in new_log
                and "outbound_grant_missing" not in new_log,
                f"status={status2} captured={len(CAPTURED)} log={new_log[-320:]!r}",
            )
            record("F2 reviewAi.generateReview（含标记，应拒发）", MEM_MARKER_TEXT)

            # ================= F3：旧 GitHub 研究接入声明后正常出站 =================
            research_ok = seed_research(work, cap["id"], "记录：STM32 时钟配置调试",
                                        f"README 摘录：{RESEARCH_SENTINEL} 时钟树配置说明", "ok1")
            CAPTURED.clear()
            retry_status, _retry_body = client.post(f"/api/research/{research_ok}/retry", {"action": "generate"})
            wait_until(lambda: len(CAPTURED) >= 1)
            sleep(0.4)
            checker.check(
                "F3 旧 GitHub 研究（已接入来源声明）生成链路出站 1 包，包内是资料摘录、不含记忆标记",
                retry_status in (200, 202) and len(CAPTURED) == 1
                and contains(CAPTURED, RESEARCH_SENTINEL) and not contains(CAPTURED, MARK_MEM),
                f"retry={retry_status} captured={len(CAPTURED)} {brief(CAPTURED)}",
            )
            record("F3 researchService.generateComparison", RESEARCH_SENTINEL)

            # ================= F4：研究摘录含 memory 标记 → 声明生效、拒发（0 包） =================
            research_bad = seed_research(work, cap["id"], "记录：STM32 时钟配置调试",
                                         f"README 摘录：{MEM_MARKER_TEXT}", "bad1")
            log_before2 = server.log_text()
            CAPTURED.clear()
            retry2_status, _retry2_body = client.post(f"/api/research/{research_bad}/retry", {"action": "generate"})
            wait_until(lambda: "outbound_memory_denied" in server.log_text()[len(log_before2):])
            new_log2 = server.log_text()[len(log_before2):]
            checker.check(
                "F4 研究载荷含 memory 结构标记 → 出站门禁拒发（0 包，outbound_memory_denied）",
                retry2_status in (200, 202) and len(CAPTURED) == 0
                and "outbound_memory_denied" in new_log2
                and "outbound_grant_missing" not in new_log2,
                f"retry={retry2_status} captured={len(CAPTURED)} log={new_log2[-320:]!r}",
            )
            record("F4 researchService.generateComparison（含标记，应拒发）", RESEARCH_SENTINEL)

            # ================= F5：静态核对——两个旧入口的 callModel 都带来源声明 =================
            review_src = (ROOT / "src/server/reviewAi.ts").read_text(encoding="utf-8")
            research_src = (ROOT / "src/server/researchService.ts").read_text(encoding="utf-8")
            checker.check(
                "F5 源码核对：reviewAi / researchService 的 callModel 调用点都带 "
                "declareOutbound 声明（不留无声明旁路）",
                review_src.count("callModel(") == 1
                and review_src.count("outbound: declareOutbound(") == 1
                and "channel: 'reviewAi.generateReview'" in review_src
                and research_src.count("callModel(") == 1
                and research_src.count("outbound: declareOutbound(") == 1
                and "channel: 'researchService.generateComparison'" in research_src,
                json.dumps({
                    "review": [review_src.count("callModel("), review_src.count("outbound: declareOutbound(")],
                    "research": [research_src.count("callModel("), research_src.count("outbound: declareOutbound(")],
                }, ensure_ascii=False),
            )

            # ================= 附加：用户可见数据未被删除 =================
            checker.check(
                "F6 扣留/拒绝不删除用户数据：记忆与记录仍然可读",
                len(ok(client, "GET", "/api/memories")["items"]) >= 1
                and (ok(client, "GET", f"/api/captures/{cap['id']}").get("capture") or {}).get("id") == cap["id"],
                "记忆与念头均应仍存在",
            )

            # ================= 证据汇总（脱敏） =================
            print("\n===== 关键请求包证据（本地模型协议桩，逐包） =====")
            for item in EVIDENCE:
                print(json.dumps(item, ensure_ascii=False))
        finally:
            server.stop()
            stub.shutdown()
            stub.server_close()
    return checker


# 逐项证据（脱敏：通道 / 包数 / 是否命中关键片段）
EVIDENCE: list = []


def record(label, needle=None):
    EVIDENCE.append({
        "channel": label,
        "packets": [{"path": e["path"], "bytes": e["bytes"],
                     "hasNeedle": bool(needle) and needle in e["raw"]} for e in CAPTURED],
    })


if __name__ == "__main__":
    try:
        result = main()
    except AssertionError as exc:
        print(f"FAIL {exc}")
        sys.exit(1)
    allok = result.report("TASK-009C-01D 缺陷 D + 缺陷 F")
    sys.exit(0 if allok else 1)
