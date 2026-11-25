"""TASK-006 ContextEngine 验收：对应 §15 的场景 A–J。

大部分断言直接打 /api/ai/context（确定性引擎，不调模型），只有 A/C/J 走完整对话链路。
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


class Model(BaseHTTPRequestHandler):
    """把服务端送来的 context.sources 里的 ref 原样引用回去。"""

    def log_message(self, *_args):
        pass

    def do_POST(self):
        request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        _system, user = (item["content"] for item in request["messages"])
        data = json.loads(user)
        sources = data.get("sources") or (data.get("context") or {}).get("sources") or []
        refs = [s["ref"] for s in sources][:3]
        result = {"answer": f"根据 {len(sources)} 条来源。", "sourceRefs": refs}
        raw = json.dumps({
            "id": "fixture", "object": "chat.completion", "created": 1, "model": "fixture",
            "choices": [{"index": 0, "message": {"role": "assistant", "content": json.dumps(result)}, "finish_reason": "stop"}],
            "usage": {"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15},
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


def serve(work):
    db = Path(work) / "ctx.sqlite"
    control = Path(work) / "ctx-control.sqlite"
    port = free_port()
    env = {**os.environ, **TEST_OWNER_ENV, "HOST": "127.0.0.1", "PORT": str(port),
           "DATABASE_URL": str(db), "SHINIAN_CONTROL_DB": str(control),
           "SHINIAN_MASTER_KEY_FILE": str(Path(work) / "master.key")}
    env.pop("SHINIAN_RESET_OWNER_PASSWORD", None)
    log = (Path(work) / "app.log").open("w+", encoding="utf-8")
    proc = subprocess.Popen(["node", "--import", "tsx", "src/server/index.ts"], cwd=ROOT,
                            env=env, stdout=log, stderr=subprocess.STDOUT)
    base = f"http://127.0.0.1:{port}"
    client = Client(base)
    client.opener.add_handler(ProxyHandler({}))
    for _ in range(140):
        try:
            if client.get("/api/session/check")[0] == 401:
                return client, proc, log, base, db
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


def ctx(client, **body):
    body.setdefault("mode", "discuss")
    return ok(client, "POST", "/api/ai/context", body)


def refs_of(bundle):
    return [s["ref"] for s in bundle["sources"]]


def run(client, base, model_base):
    cap = ok(client, "POST", "/api/captures", {
        "rawText": "今天用 STM32F103C8T6 做了 GPIO 点灯实验，串口助手能看到输出",
    })["capture"]
    ref = f"capture:{cap['id']}"
    topic = ok(client, "POST", "/api/topics", {
        "title": "STM32 入门", "operationId": "t1", "captureIds": [cap["id"]],
        "exploringQuestion": "能否独立跑通外设驱动",
    })["topic"]

    # ---------- A. 跨会话记忆 ----------
    board = ok(client, "POST", "/api/memories", {
        "kind": "knowledge", "content": "我使用 STM32F103C8T6 开发板",
        "sourceRef": ref, "title": "开发板型号",
    })["memory"]
    plan = ok(client, "POST", "/api/plans", {
        "content": {"title": "点亮 LED", "goal": "跑通 GPIO",
                    "steps": [{"id": "env", "title": "装工具链"}, {"id": "gpio", "title": "点灯"}]},
        "topicId": topic["id"], "operationId": "p1",
    })["plan"]
    attempt = ok(client, "POST", "/api/attempts", {
        "step": "跑通 GPIO 点灯", "captureId": cap["id"], "topicId": topic["id"],
        "planStep": {"planId": plan["id"], "stepId": "gpio", "revision": plan["revision"]},
        "resultText": "点灯成功，串口有输出", "outcome": "success",
        "openQuestions": "还不会用定时器", "operationId": "a1",
    })["attempt"]
    ok(client, "POST", f"/api/plans/{plan['id']}/steps/gpio/decision", {
        "decision": "done", "revision": plan["revision"], "operationId": "d1",
    })

    # 全新会话 = 不传任何 refs，只发一句话
    bundle = ctx(client, query="我用的是什么开发板？")
    assert f"memory:{board['id']}" in refs_of(bundle), bundle["sources"]
    assert bundle["topicState"] is None, "未指定主题时不应凭空注入主题状态"
    print("PASS A 跨会话：不带任何 refs 也能检索到长期记忆")

    # ---------- B. 主题恢复 ----------
    with_topic = ctx(client, query="继续这个主题", topicId=topic["id"])
    state = with_topic["topicState"]
    assert state and state["topicId"] == topic["id"]
    assert state["exploringQuestion"] == "能否独立跑通外设驱动"
    steps = {s["id"]: s["status"] for s in state["latestPlan"]["steps"]}
    assert steps["gpio"] == "done" and steps["env"] == "open", steps
    assert any(a["id"] == attempt["id"] for a in state["recentAttempts"])
    assert "还不会用定时器" in state["openQuestions"]
    print("PASS B 主题恢复：真实计划步骤状态、最近实践、未解决问题都可还原（非 AI 摘要）")

    # 无主题时不得武断挑一个
    assert ctx(client, query="继续")["topicState"] is None
    print("PASS B2 「继续」但没有主题依据时，不武断选择主题")

    # ---------- C. 更换模型后记忆仍可用 ----------
    ok(client, "PUT", "/api/settings/ai", {
        "name": "fixture-a", "baseUrl": model_base + "/v1",
        "apiKey": "fixture-model-key", "modelId": "fixture", "allowLocal": True,
    })
    first = ok(client, "POST", "/api/ai/respond", {"mode": "discuss", "input": "我用什么开发板？"})
    assert any(c["ref"] == f"memory:{board['id']}" for c in first["citations"]), first["citations"]
    ok(client, "PUT", "/api/settings/ai", {
        "name": "fixture-b", "baseUrl": model_base + "/v1",
        "apiKey": "fixture-model-key", "modelId": "fixture-2", "allowLocal": True,
    })
    second = ok(client, "POST", "/api/ai/respond", {"mode": "discuss", "input": "我用什么开发板？"})
    assert any(c["ref"] == f"memory:{board['id']}" for c in second["citations"])
    print("PASS C 换模型后（fixture → fixture-2）同一份记忆仍被检索并引用")

    # ---------- D. 记忆更新后使用最新信息 ----------
    swapped = ok(client, "PATCH", f"/api/memories/{board['id']}", {
        "revision": board["revision"], "content": "我现在主要用 STM32F407 开发板",
    })["memory"]
    after = ctx(client, query="我用什么开发板？")
    memory_item = next(s for s in after["sources"] if s["ref"] == f"memory:{board['id']}")
    assert "F407" in memory_item["excerpt"], memory_item["excerpt"]
    assert "F103" not in memory_item["excerpt"], "不得继续使用被替换的旧内容"
    print("PASS D 记忆更新后上下文使用最新有效内容")

    # ---------- E. 停用 / 删除后不再注入 ----------
    ok(client, "POST", f"/api/memories/{board['id']}/disable", {"revision": swapped["revision"]})
    assert f"memory:{board['id']}" not in refs_of(ctx(client, query="我用什么开发板？"))
    ok(client, "POST", f"/api/memories/{board['id']}/enable", {"revision": swapped["revision"] + 1})
    assert f"memory:{board['id']}" in refs_of(ctx(client, query="我用什么开发板？"))
    deleted = ok(client, "POST", "/api/memories", {
        "kind": "preference", "content": "偏好硬件实验学习", "sourceRef": ref,
    })["memory"]
    assert f"memory:{deleted['id']}" in refs_of(ctx(client, query="硬件实验"))
    ok(client, "DELETE", f"/api/memories/{deleted['id']}", {"revision": deleted["revision"]})
    assert f"memory:{deleted['id']}" not in refs_of(ctx(client, query="硬件实验"))
    print("PASS E 停用/删除/恢复立即反映到实际发送的上下文")

    # ---------- F. 无历史记录不得虚构 ----------
    empty = ctx(client, query="量子纠缠实验的历史记录")
    assert empty["sources"] == [], empty["sources"]
    assert any("没有找到" in note for note in empty["notes"]), empty["notes"]
    no_evidence = ok(client, "POST", "/api/ai/respond", {
        "mode": "recall", "input": "量子纠缠实验的历史记录",
    })
    assert no_evidence["status"] == "no_evidence" and no_evidence["citations"] == []
    print("PASS F 没有相关记录时明确返回 no_evidence，不虚构用户经历")

    # ---------- G. 检索准确性 ----------
    g_cap = ok(client, "POST", "/api/captures", {"rawText": "焊接时烙铁温度 350 度最合适"})["capture"]
    g_ref = f"capture:{g_cap['id']}"
    ok(client, "POST", "/api/memories", {
        "kind": "experience", "content": "烙铁 350 度焊接小元件不虚焊", "sourceRef": g_ref,
    })
    hit = refs_of(ctx(client, query="烙铁温度多少合适"))
    assert any(r in hit for r in (g_ref, f"capture:{g_cap['id']}")), hit
    # 跨主题排除：主题范围内的记忆不应混入其他主题
    other_topic = ok(client, "POST", "/api/topics", {"title": "焊接练习", "operationId": "t2"})["topic"]
    ok(client, "POST", "/api/memories", {
        "kind": "decision", "content": "焊接主题决定只用无铅焊锡", "sourceRef": g_ref,
        "scope": "topic", "topicId": other_topic["id"],
    })
    scoped_hit = refs_of(ctx(client, query="焊接", topicId=other_topic["id"]))
    assert any("无铅焊锡" in (s["excerpt"] or "") for s in ctx(client, query="焊接", topicId=other_topic["id"])["sources"])
    unrelated = ctx(client, query="STM32 中断优先级", topicId=topic["id"])
    assert not any("无铅焊锡" in (s["excerpt"] or "") for s in unrelated["sources"]), "无关主题的记忆不得混入"
    print("PASS G 中文关键词命中、主题范围隔离、无关信息排除")

    # ---------- I. 预算控制 ----------
    for i in range(12):
        ok(client, "POST", "/api/captures", {"rawText": f"定时器实验记录第 {i} 次：调整预分频得到不同频率"})
    blown = ctx(client, query="定时器实验", budgetChars=1000)
    assert blown["budget"]["usedChars"] <= 1000
    assert blown["dropped"], "超预算时应显式记录被丢弃的条目"
    assert any("未静默修改" in note for note in blown["notes"])
    capped = ctx(client, query="定时器实验", budgetChars=18000)
    assert len(capped["sources"]) <= capped["budget"]["itemLimit"] <= 8
    print("PASS I 上下文受条数与字符预算双重约束，且显式报告丢弃项")

    # ---------- J. 模型不可用 ----------
    ok(client, "PUT", "/api/settings/ai", {
        "name": "broken", "baseUrl": "http://127.0.0.1:1/v1",
        "apiKey": "fixture-model-key", "modelId": "fixture", "allowLocal": True,
    })
    status, _ = client.request("POST", "/api/ai/respond", {"mode": "discuss", "input": "测试"})
    assert status >= 500, f"模型不可用应明确失败，实际 {status}"
    assert ctx(client, query="我用什么开发板？")["sources"], "上下文引擎不依赖模型"
    ok(client, "POST", "/api/memories", {"kind": "goal", "content": "想跑通定时器", "sourceRef": ref})
    ok(client, "GET", "/api/memories?limit=5")
    print("PASS J 模型不可用时，上下文预览与记忆管理仍可用")

    # ---------- H. 安全隔离 ----------
    anon = Client(base)
    anon.opener.add_handler(ProxyHandler({}))
    assert anon.request("POST", "/api/ai/context", {"query": "x"})[0] == 401
    print("PASS H 未登录无法调用上下文引擎（跨账号隔离依赖 P2，见其他套件的 SKIP）")


def main():
    with TemporaryDirectory(prefix="shinian-context-test-") as work, \
         ThreadingHTTPServer(("127.0.0.1", 0), Model) as model:
        Thread(target=model.serve_forever, daemon=True).start()
        try:
            client, proc, log, base, db = serve(work)
            try:
                client.login()
                run(client, base, f"http://127.0.0.1:{model.server_port}")
            except Exception:
                log.seek(0)
                print(log.read())
                raise
            finally:
                proc.terminate()
                proc.wait(10)
                log.close()
            print()
            print("SKIP H2 真正两个账号互不可检索：租户隔离未落地（P2）。")
        finally:
            model.shutdown()


if __name__ == "__main__":
    try:
        main()
    except AssertionError as exc:
        print(f"FAIL {exc}")
        sys.exit(1)
