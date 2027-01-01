"""Exercise the workspace HTTP contract on a temporary SQLite database and model."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import socket
import sqlite3
import subprocess
from tempfile import TemporaryDirectory
from threading import Thread
from time import sleep
from urllib.request import ProxyHandler

from common import Client, TEST_OWNER_ENV, TEST_PASSWORD, TEST_USERNAME

ROOT = Path(__file__).resolve().parents[1]
PROPOSAL = {
    "title": "Photography",
    "goal": "Document the conditions of a useful test",
    "steps": [{"id": "test", "title": "Take a sample"}, {"id": "compare", "title": "Compare it", "dependsOn": ["test"]}],
}


class Model(BaseHTTPRequestHandler):
    calls = []

    def log_message(self, *_args):
        pass

    def do_POST(self):
        request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        system, user = (item["content"] for item in request["messages"])
        data = json.loads(user)
        self.calls.append(data)
        if "规划草案" in system:
            if data["request"] == "invalid":
                result = {"title": "Invalid"}
            else:
                if data["request"] == "slow":
                    sleep(0.5)
                result = PROPOSAL
        elif "语义关系" in system:
            result = {"type": "supports", "basis": "两条记录包含实测的照明条件"}
        elif "整理念头" in system:
            result = {"title": "灯光测试", "organizedText": "梳理灯光条件", "questions": []}
        elif "总结经验" in system:
            result = {"title": "测试所得", "understanding": "侧光保留表面细节",
                      "conditions": "室内", "limitations": "只做了一次", "modelBasis": "inference"}
        else:
            refs = ["capture:unknown"] if data["question"] == "unverifiable" else [r["ref"] for r in data["sources"]]
            result = {"answer": "根据已选资料作答。", "sourceRefs": refs}
        raw = json.dumps({
            "id": "fixture", "object": "chat.completion", "created": 1, "model": "fixture",
            "choices": [{"index": 0, "message": {"role": "assistant", "content": json.dumps(result)}, "finish_reason": "stop"}],
            "usage": {"prompt_tokens": 20, "completion_tokens": 10, "total_tokens": 30},
        }).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)


def request(client, method, route, expected, body=None, error=None):
    status, result = client.request(method, "/api" + route, body)
    assert status == expected, (method, route, status, result)
    if error:
        assert result["error"] == error, result
    return result


def check_workspace(client, db, provider_base):
    get = lambda path: request(client, "GET", path, 200)
    post = lambda path, code, payload: request(client, "POST", path, code, payload)
    assert get("/openapi.json")["paths"]["/api/plan-drafts/{id}/accept"]["post"]["requestBody"]
    _intent = post("/ai/intent", 200, {"mode": "capture", "input": "直接记录"})
    # TASK-009A 起该接口为增量扩展（新增 intent / confidence / signals 等字段），
    # 这里只校验对既有调用方承诺的两个字段。
    assert _intent["mode"] == "capture" and _intent["requiresChoice"] is False
    assert post("/ai/respond", 200, {"mode": "recall", "input": "无来源"})["status"] == "no_evidence"
    request(client, "POST", "/ai/plan-drafts", 409, {"prompt": "test", "operationId": "unconfigured"}, "ai_not_configured")

    original = "晨间Photography练习" + "光" * 1200 + "末尾"
    capture = post("/captures", 200, {"rawText": original})["capture"]
    capture_ref = "capture:" + capture["id"]
    topic = post(f"/captures/{capture['id']}/topic", 201, {
        "title": "灯光", "description": "试拍说明", "category": "练习", "operationId": "topic-1",
    })["topic"]
    assert topic["description"] == "试拍说明"
    manual = post("/plans", 201, {"content": PROPOSAL, "operationId": "manual-1"})["plan"]
    assert manual["topicId"] is None
    path = "/plans/" + manual["id"]
    assert post(path + "/transition", 200, {"status": "paused", "revision": 1, "operationId": "pause-1"})["plan"]["status"] == "paused"
    assert post(path + "/transition", 200, {"status": "active", "revision": 2, "operationId": "resume-1"})["plan"]["revision"] == 3
    request(client, "PATCH", path, 409,
            {"revision": 2, "topicId": topic["id"], "operationId": "edit-stale"}, "revision_conflict")
    request(client, "PATCH", path, 200,
            {"revision": 3, "topicId": topic["id"], "operationId": "edit-topic"})
    assert [version["revision"] for version in get(path + "/versions")["items"]] == [4, 3, 2, 1]

    attempt = post("/attempts", 201, {
        "operationId": "direct-1", "step": "侧光拍摄", "resultText": "侧光保留表面细节", "state": "done",
        "problems": "没有对照图", "openQuestions": "其它材质是否适用",
        "evidence": [{"label": "样片", "url": "https://example.invalid/photo"}],
        "planStep": {"planId": manual["id"], "stepId": "test", "revision": 4},
    })["attempt"]
    attempt_ref = "attempt:" + attempt["id"]
    assert get("/attempts/" + attempt["id"])["capture"] is None
    assert get("/attempts?topicId=" + topic["id"])["items"][0]["id"] == attempt["id"]
    assert get(f"/topics/{topic['id']}/attempts")["attempts"][0]["id"] == attempt["id"]
    assert get("/search?q=侧光")["attempts"][0]["id"] == attempt["id"]
    assert get(f"/knowledge-relations?node={attempt_ref}")["items"][0]["targetRef"] == attempt_ref

    request(client, "PUT", "/settings/ai", 200, {
        "name": "Local fixture", "baseUrl": provider_base + "/v1",
        "apiKey": "fixture-model-key", "modelId": "fixture", "allowLocal": True,
    })
    invalid = {"operationId": "invalid-ai", "prompt": "invalid"}
    request(client, "POST", "/ai/plan-drafts", 502, invalid, "invalid_response")
    assert len(get("/plan-drafts")["items"]) == 0
    draft_input = {"operationId": "ai-plan-1", "prompt": "slow", "refs": [capture_ref]}
    with ThreadPoolExecutor(max_workers=2) as pool:
        initial = pool.submit(post, "/ai/plan-drafts", 201, draft_input)
        for _ in range(50):
            if any(item.get("request") == "slow" for item in Model.calls):
                break
            sleep(0.01)
        request(client, "POST", "/ai/plan-drafts", 409, draft_input, "generation_in_progress")
        draft = initial.result()["draft"]
    assert post("/ai/plan-drafts", 200, draft_input)["replayed"]
    assert sum(item.get("request") == "slow" for item in Model.calls) == 1
    assert len(get("/plans")["items"]) == 1

    draft_path = "/plan-drafts/" + draft["id"]
    selected_content = {**PROPOSAL, "steps": PROPOSAL["steps"][:1]}
    assert request(client, "PATCH", draft_path, 200, {"revision": 1, "content": selected_content})["draft"]["revision"] == 2
    assert post(draft_path + "/defer", 200, {"revision": 2, "operationId": "defer-1"})["draft"]["status"] == "deferred"
    accept_input = {"revision": 3, "content": selected_content, "operationId": "accept-1"}
    accepted = post(draft_path + "/accept", 200, accept_input)
    assert accepted["plan"]["content"] == selected_content
    assert post(draft_path + "/accept", 200, accept_input)["replayed"]
    request(client, "POST", draft_path + "/accept", 409, {**accept_input, "content": PROPOSAL}, "operation_id_conflict")
    with closing(sqlite3.connect(db)) as conn, conn:
        assert conn.execute("SELECT count(*) FROM schedule_blocks").fetchone() == (0,)
        assert conn.execute("SELECT count(*) FROM attempts").fetchone() == (1,)

    amendment = post("/ai/plan-drafts", 201, {"prompt": "revise", "targetPlanId": manual["id"], "operationId": "ai-update"})["draft"]
    request(client, "PATCH", path, 200, {"revision": 4, "content": selected_content, "operationId": "later"})
    request(client, "POST", f"/plan-drafts/{amendment['id']}/accept", 409,
            {"revision": 1, "content": selected_content, "operationId": "accept-stale"}, "plan_draft_stale")
    with closing(sqlite3.connect(db)) as conn, conn:
        conn.execute("UPDATE plan_drafts SET expires_at = 0 WHERE id = ?", (amendment["id"],))
    request(client, "POST", f"/plan-drafts/{amendment['id']}/accept", 409,
            {"revision": 1, "content": selected_content, "operationId": "accept-expired"}, "plan_draft_expired")

    organized = post(f"/captures/{capture['id']}/organize-draft", 200, None)
    assert organized["source"]["excerpt"] == original
    assert get(f"/captures/{capture['id']}")["capture"]["rawText"] == original
    experience_draft = post(f"/attempts/{attempt['id']}/experience-draft", 200, None)
    assert get("/experiences")["experiences"] == []
    request(client, "PATCH", "/attempts/" + attempt["id"], 200,
            {"revision": attempt["revision"], "step": "侧光拍摄复核"})
    request(client, "POST", "/experiences", 409, {
        **experience_draft["draft"], **experience_draft["confirmation"], "operationId": "stale-experience",
    }, "context_changed")
    experience_draft = post(f"/attempts/{attempt['id']}/experience-draft", 200, None)
    experience = post("/experiences", 201, {
        **experience_draft["draft"], **experience_draft["confirmation"], "operationId": "save-experience",
    })["experience"]
    assert get("/knowledge-relations?type=evidence")["items"][0]["targetRef"] == attempt_ref
    assert experience["id"]
    relation = post("/ai/knowledge-relations", 200, {"sourceRef": capture_ref, "targetRef": attempt_ref})["relation"]
    assert relation["status"] == "pending"
    assert not get("/knowledge-relations?type=supports")["items"]
    relation_path = "/knowledge-relations/" + relation["id"]
    relation = request(client, "PATCH", relation_path, 200, {"revision": 1, "status": "confirmed"})["relation"]
    assert get("/knowledge-relations?type=supports")["items"][0]["id"] == relation["id"]

    memory = post("/memories", 201, {"kind": "preference", "content": "偏好使用侧光", "sourceRef": capture_ref})["memory"]
    memory_ref = "memory:" + memory["id"]
    candidate = next(item for item in get("/ai/recall?q=侧光")["records"] if item["ref"] == memory_ref)
    assert candidate["sourceRef"] == capture_ref and candidate["basis"] == "user_confirmed"
    answer_body = {"mode": "recall", "input": "我的偏好", "refs": [memory_ref]}
    assert post("/ai/respond", 200, answer_body)["citations"][0]["ref"] == memory_ref
    request(client, "POST", "/ai/respond", 502, {**answer_body, "input": "unverifiable"}, "invalid_response")
    memory_path = "/memories/" + memory["id"]
    request(client, "PATCH", memory_path, 200, {"revision": 1, "enabled": False})
    assert not any(item["ref"] == memory_ref for item in get("/ai/recall?q=侧光")["records"])
    call_count = len(Model.calls)
    request(client, "POST", "/ai/respond", 409, answer_body, "memory_disabled")
    assert len(Model.calls) == call_count
    export = get("/export")
    assert export["schemaVersion"] == 8 and len(export["data"]["plans"]) == 2
    assert export["data"]["memories"][0]["enabled"] is False
    assert "fixture-model-key" not in json.dumps(export)
    request(client, "DELETE", f"/captures/{capture['id']}", 200)
    request(client, "GET", memory_path, 404, error="memory_not_found")
    request(client, "GET", relation_path, 404, error="knowledge_relation_not_found")
    request(client, "DELETE", f"/topics/{topic['id']}", 200)
    assert get(path)["plan"]["topicId"] is None and get(path)["plan"]["revision"] == 6
    assert get(f"/attempts/{attempt['id']}")["attempt"]["planRevision"] == 4
    request(client, "DELETE", path, 200, {"revision": 6})
    assert get(f"/attempts/{attempt['id']}")["attempt"]["planStepId"] is None
    print("PASS Planning, practice, evidence, AI validation, memory, relations, export and deletion")


def main():
    with TemporaryDirectory(prefix="shinian-workspace-test-") as work, \
         ThreadingHTTPServer(("127.0.0.1", 0), Model) as model:
        Thread(target=model.serve_forever, daemon=True).start()
        try:
            with closing(socket.socket()) as sock:
                sock.bind(("127.0.0.1", 0))
                port = sock.getsockname()[1]
            db = Path(work) / "workspace.sqlite"
            control = Path(work) / "control.sqlite"
            env = {**os.environ, **TEST_OWNER_ENV, "HOST": "127.0.0.1", "PORT": str(port),
                   "DATABASE_URL": str(db), "SHINIAN_CONTROL_DB": str(control),
                   "SHINIAN_MASTER_KEY_FILE": str(Path(work) / "master.key")}
            env.pop("SHINIAN_RESET_OWNER_PASSWORD", None)
            base = f"http://127.0.0.1:{port}"
            with (Path(work) / "app.log").open("w+", encoding="utf-8") as log:
                process = subprocess.Popen(["node", "--import", "tsx", "src/server/index.ts"], cwd=ROOT,
                                           env=env, stdout=log, stderr=subprocess.STDOUT)
                try:
                    guest = Client(base)
                    guest.opener.add_handler(ProxyHandler({}))
                    for _ in range(100):
                        try:
                            st, payload = guest.get("/api/session/check")
                            if st == 200 and isinstance(payload, dict) and payload.get("ok") is True:
                                break
                        except OSError:
                            pass
                        if process.poll() is not None:
                            break
                        sleep(0.05)
                    check_status, check_body = guest.get("/api/session/check")
                    assert check_status == 200 and isinstance(check_body, dict) and check_body.get("ok") is True and check_body.get("accountId"), (check_status, check_body)
                    local_account_id = check_body["accountId"]
                    for path in ["/captures", "/search?q=private", "/graph", "/export", "/memories", "/settings/ai"]:
                        request(guest, "GET", path, 200)
                    created_empty = request(guest, "POST", "/session/create", 200, {})
                    assert created_empty.get("ok") is True and created_empty.get("accountId") == local_account_id, created_empty
                    created_compat = request(guest, "POST", "/session/create", 200, {"username": TEST_USERNAME, "password": TEST_PASSWORD})
                    assert created_compat.get("ok") is True and created_compat.get("accountId") == local_account_id, created_compat
                    # 账号与会话在控制库，业务数据在租户库，两者必须分开。
                    with closing(sqlite3.connect(control)) as conn, conn:
                        assert conn.execute("SELECT count(*) FROM accounts").fetchone() == (1,)
                    with closing(sqlite3.connect(db)) as conn, conn:
                        assert conn.execute("PRAGMA foreign_key_check").fetchall() == []
                    print("PASS Passwordless single-user session and Web HTTP routes")
                    check_workspace(guest, db, f"http://127.0.0.1:{model.server_port}")
                    request(guest, "POST", "/session/destroy", 200)
                    after_status, after_check = guest.get("/api/session/check")
                    assert after_status == 200 and isinstance(after_check, dict) and after_check.get("ok") is True and after_check.get("accountId") == local_account_id, (after_status, after_check)
                    request(guest, "GET", "/captures", 200)
                except Exception:
                    log.seek(0)
                    print(log.read())
                    raise
                finally:
                    process.terminate()
                    process.wait(10)
        finally:
            model.shutdown()


if __name__ == "__main__":
    main()
