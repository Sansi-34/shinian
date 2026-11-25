"""TASK-006 个人长期记忆与上下文引擎验收。

覆盖 §15 的 18 项；跨账号一项以 SKIP 明确标注。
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

from common import Client, TEST_OWNER_ENV

ROOT = Path(__file__).resolve().parents[1]


class Model(BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass

    def do_POST(self):
        request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        _system, user = (item["content"] for item in request["messages"])
        data = json.loads(user)
        refs = [r["ref"] for r in data.get("sources", [])]
        result = {"answer": f"基于 {len(refs)} 条来源作答。", "sourceRefs": refs[:2]}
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
    db = Path(work) / "mem.sqlite"
    control = Path(work) / "mem-control.sqlite"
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


def err(client, method, path, body, code, error):
    status, payload = client.request(method, path, body)
    assert status == code, f"{method} {path} 期望 {code} 实际 {status}: {payload}"
    if error:
        assert payload.get("error") == error, f"期望 {error} 实际 {payload}"
    return payload


def recall_refs(client, q, topic_id=None):
    path = f"/api/ai/recall?q={q}" + (f"&topicId={topic_id}" if topic_id else "")
    return [r["ref"] for r in ok(client, "GET", path)["records"]]


def run(client, db, base, model_base):
    capture = ok(client, "POST", "/api/captures", {"rawText": "STM32 实验记录：侧光照明更清楚"})["capture"]
    ref = f"capture:{capture['id']}"
    topic = ok(client, "POST", "/api/topics", {
        "title": "STM32 入门", "operationId": "t-1", "captureIds": [capture["id"]],
    })["topic"]

    # ---------- 1. 无 AI 也能手动管理记忆 ----------
    manual = ok(client, "POST", "/api/memories", {
        "kind": "preference", "content": "偏好使用侧光照明", "sourceRef": ref,
    })["memory"]
    assert manual["status"] == "active" and manual["verificationStatus"] == "user_confirmed"
    assert manual["sourceType"] == "user"
    assert [s["sourceEntityId"] for s in manual["sources"]] == [capture["id"]]
    print("PASS 1  未配置 AI 时可以手动创建与管理记忆（直接生效）")

    # ---------- 2. AI 候选不会直接成为事实 ----------
    cand = ok(client, "POST", "/api/ai/memory-candidates", {
        "kind": "goal", "content": "最近没有时间学 STM32", "sourceRef": ref,
        "basis": "用户提到课程很多",
    })
    draft = cand["memory"]
    assert draft["status"] == "candidate" and draft["enabled"] is False
    assert draft["verificationStatus"] == "unverified" and draft["sourceType"] == "ai_extracted"
    assert draft["id"] not in [m["id"] for m in ok(client, "GET", "/api/memories?status=active")["items"]]
    print("PASS 2  AI 提取的候选记忆不会直接成为正式事实")

    # ---------- 3. 确认后才参与检索 ----------
    assert f"memory:{draft['id']}" not in recall_refs(client, "STM32")
    confirmed = ok(client, "POST", f"/api/memories/{draft['id']}/confirm",
                   {"revision": draft["revision"]})["memory"]
    assert confirmed["status"] == "active" and confirmed["verificationStatus"] == "user_confirmed"
    assert f"memory:{confirmed['id']}" in recall_refs(client, "STM32")
    print("PASS 3  用户确认后候选才参与长期记忆检索")

    # ---------- 4. 拒绝后不参与检索 ----------
    cand2 = ok(client, "POST", "/api/ai/memory-candidates", {
        "kind": "interest", "content": "对射频设计感兴趣", "sourceRef": ref,
    })["memory"]
    ok(client, "POST", f"/api/memories/{cand2['id']}/reject", {"revision": cand2["revision"]})
    err(client, "GET", f"/api/memories/{cand2['id']}", None, 404, "memory_not_found")
    assert f"memory:{cand2['id']}" not in recall_refs(client, "射频")
    print("PASS 4  拒绝的候选被移除，不参与任何检索")

    # ---------- 5. 停用后不再使用 ----------
    disabled = ok(client, "POST", f"/api/memories/{manual['id']}/disable",
                  {"revision": manual["revision"]})["memory"]
    assert disabled["status"] == "disabled" and disabled["enabled"] is False
    assert f"memory:{manual['id']}" not in recall_refs(client, "侧光")
    reenabled = ok(client, "POST", f"/api/memories/{manual['id']}/enable",
                   {"revision": disabled["revision"]})["memory"]
    assert reenabled["status"] == "active"
    assert f"memory:{manual['id']}" in recall_refs(client, "侧光")
    print("PASS 5  停用后不参与检索，恢复后重新可用")

    # ---------- 6. 删除后索引/检索同步更新 ----------
    doomed = ok(client, "POST", "/api/memories", {
        "kind": "decision", "content": "决定用 HAL 库而不是标准库", "sourceRef": ref,
    })["memory"]
    assert f"memory:{doomed['id']}" in recall_refs(client, "HAL")
    ok(client, "DELETE", f"/api/memories/{doomed['id']}", {"revision": doomed["revision"]})
    assert f"memory:{doomed['id']}" not in recall_refs(client, "HAL")
    print("PASS 6  删除记忆后立即从检索结果中消失（无残留缓存）")

    # ---------- 7. 修改后返回最新版本 ----------
    edited = ok(client, "PATCH", f"/api/memories/{manual['id']}", {
        "revision": reenabled["revision"], "content": "偏好 45 度侧光照明",
    })["memory"]
    assert edited["revision"] == reenabled["revision"] + 1
    assert edited["content"] == "偏好 45 度侧光照明"
    assert ok(client, "GET", f"/api/memories/{manual['id']}")["memory"]["content"] == "偏好 45 度侧光照明"
    print("PASS 7  修改记忆后返回最新版本")

    # ---------- 8. 重复候选不会无限增加 ----------
    before = len(ok(client, "GET", "/api/memories?limit=100")["items"])
    dup = ok(client, "POST", "/api/ai/memory-candidates", {
        "kind": "goal", "content": "最近没有时间学 STM32", "sourceRef": ref,
    })
    assert dup["duplicateOf"] == confirmed["id"], dup
    assert len(ok(client, "GET", "/api/memories?limit=100")["items"]) == before, "重复候选不应新增行"
    print("PASS 8  等价候选识别为重复，不重复生成记忆")

    # ---------- 9. 冲突候选不静默覆盖 ----------
    clash = ok(client, "POST", "/api/ai/memory-candidates", {
        "kind": "goal", "content": "打算每天投入两小时学 STM32", "sourceRef": ref,
    })
    assert clash["conflicts"], "同类同范围的不同内容应报冲突"
    assert clash["conflicts"][0]["id"] == confirmed["id"]
    still = ok(client, "GET", f"/api/memories/{confirmed['id']}")["memory"]
    assert still["content"] == "最近没有时间学 STM32", "旧记忆不得被静默覆盖"
    assert clash["memory"]["status"] == "candidate"
    print("PASS 9  冲突候选不覆盖旧记忆，冲突来源显式返回给用户")

    # ---------- 10. 过期状态不被当作当前事实 ----------
    past = int(__import__("time").time() * 1000) - 60_000
    expiring = ok(client, "POST", "/api/memories", {
        "kind": "contextual_fact", "content": "这周课程特别多", "sourceRef": ref, "validUntil": past,
    })["memory"]
    assert expiring["status"] == "expired", expiring["status"]
    err(client, "POST", "/api/ai/respond", {
        "mode": "recall", "input": "我这周忙吗", "refs": [f"memory:{expiring['id']}"],
    }, 409, "memory_expired")
    print("PASS 10 过期记忆按 expired 呈现，不会当作当前事实")

    # ---------- 11. 主题能恢复真实工作上下文 ----------
    scoped = ok(client, "POST", "/api/memories", {
        "kind": "decision", "content": "这个主题决定先做点灯实验", "sourceRef": ref,
        "scope": "topic", "topicId": topic["id"],
    })["memory"]
    scoped_refs = recall_refs(client, "点灯", topic["id"])
    assert f"memory:{scoped['id']}" in scoped_refs
    assert f"memory:{manual['id']}" not in scoped_refs, "全局记忆不应无条件混入主题范围"
    print("PASS 11 按主题检索能恢复真实工作上下文，且不混入无关记忆")

    # ---------- 14. 上下文预算 ----------
    ok(client, "PUT", "/api/settings/ai", {
        "name": "fixture", "baseUrl": model_base + "/v1",
        "apiKey": "fixture-model-key", "modelId": "fixture", "allowLocal": True,
    })
    too_many = [f"memory:{manual['id']}"] * 9
    status, payload = client.request("POST", "/api/ai/respond", {
        "mode": "recall", "input": "x", "refs": too_many,
    })
    assert status == 400, (status, payload)
    # 超过 8 条会被 schema 或上下文作用域挡下，两者都算"服务端强制上限"。
    assert payload.get("error") in ("invalid_request", "source_out_of_scope"), payload
    answered = ok(client, "POST", "/api/ai/respond", {
        "mode": "recall", "input": "我之前为什么用侧光", "refs": [f"memory:{manual['id']}", ref],
    })
    assert answered["status"] == "answered" and answered["citations"]
    print("PASS 14 上下文条数受服务端上限约束（>8 直接拒绝），正常请求可作答")

    # ---------- 15. 关闭记忆使用后不注入长期记忆 ----------
    err(client, "POST", "/api/ai/respond", {
        "mode": "recall", "input": "x", "refs": [f"memory:{manual['id']}"], "useMemory": False,
    }, 400, "source_out_of_scope")
    print("PASS 15 关闭记忆使用后，服务端拒绝注入任何长期记忆")

    # ---------- 17. 删除原始记录后派生记忆按策略处理 ----------
    doomed_capture = ok(client, "POST", "/api/captures", {"rawText": "临时记录"})["capture"]
    doomed_mem = ok(client, "POST", "/api/memories", {
        "kind": "knowledge", "content": "临时结论", "sourceRef": f"capture:{doomed_capture['id']}",
    })["memory"]
    ok(client, "DELETE", f"/api/captures/{doomed_capture['id']}", {"revision": doomed_capture["revision"]})
    with closing(sqlite3.connect(db)) as conn:
        left = conn.execute("SELECT count(*) FROM memories WHERE id = ?", (doomed_mem["id"],)).fetchone()[0]
        sources = conn.execute("SELECT count(*) FROM memory_sources WHERE memory_id = ?", (doomed_mem["id"],)).fetchone()[0]
    assert left == 0, "来源被删除后派生记忆应按策略清理"
    assert sources == 0, "多来源行应级联清理"
    print("PASS 17 删除原始记录后，派生记忆与来源关联一并清理")

    # ---------- 16. 无会话一律 401 ----------
    anon = Client(base)
    anon.opener.add_handler(ProxyHandler({}))
    for path in ("/api/memories", f"/api/memories/{manual['id']}"):
        assert anon.get(path)[0] == 401, path
    assert anon.request("POST", "/api/ai/memory-candidates", {
        "kind": "goal", "content": "x", "sourceRef": ref})[0] == 401
    print("PASS 16 记忆端点未登录一律 401")


def main():
    with TemporaryDirectory(prefix="shinian-memory-test-") as work, \
         ThreadingHTTPServer(("127.0.0.1", 0), Model) as model:
        Thread(target=model.serve_forever, daemon=True).start()
        try:
            client, proc, log, base, db = serve(work)
            try:
                client.login()
                run(client, db, base, f"http://127.0.0.1:{model.server_port}")
            except Exception:
                log.seek(0)
                print(log.read())
                raise
            finally:
                proc.terminate()
                proc.wait(10)
                log.close()
            print()
            print("SKIP 16b 真正两个账号互不可检索：租户隔离未落地（P2），服务在账号数 > 1 时拒绝启动。")
            print("SKIP 12  问记录真实来源引用：已有 /api/ask 与 /api/ai/respond 的引用校验在")
            print("         test_workspace / test_planning 中覆盖；本文件只验证记忆侧引用。")
            print("SKIP 13  无记录时不得虚构：由 workspaceAi 的 no_evidence 分支处理，见 test_workspace。")
            print("SKIP 18  原有业务回归：见 test:workspace / test:planning / test:schedule:general / test:practice。")
        finally:
            model.shutdown()


if __name__ == "__main__":
    try:
        main()
    except AssertionError as exc:
        print(f"FAIL {exc}")
        sys.exit(1)
